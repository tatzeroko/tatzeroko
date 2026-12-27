// What core and its Apex engine answer on fixed inputs, to compare two
// revisions of them, or two builds of the engine.
//
//   node scripts/core-baseline.mjs record <checkout> <out folder> [corpora folder]
//   node scripts/core-baseline.mjs compare <out folder A> <out folder B> [--expect <section>,...]
//   node scripts/core-baseline.mjs time <checkout> <runs> [corpora folder] [--json <file>]
//
// <checkout> is a worktree of this repository with packages/core built, and
// from the Rust engine on packages/native too (`build:rust`, then `build`).
// TATZEROKO_BUILD=wasm asks its WebAssembly build. A checkout from before the
// Rust engine, up to the tag rust-dual-engine-c15a5e9, is asked through the
// TypeScript engine core had then: `pnpm baseline:compare --base
// rust-dual-engine-c15a5e9` compares with it.
//
// `record` writes one JSON-lines file per corpus: the scan, Apex facts,
// each Apex file's outline (document symbols), the engine's items at
// sampled names, outgoing calls of sampled methods, each declared type's
// supertypes, subtypes and implementations, the implementations of a
// sample of methods and properties, workspace symbols for a
// fixed list of queries per corpus, definitions, hovers,
// completion and signature help at sampled positions,
// references from a sample of names, incoming calls of the methods among
// them, LWC, link and named indexes, template answers, generated typings and
// their source maps, the answers on truncated
// copies of files (half-typed source), and the answers after incremental
// updates. A small in-memory corpus adds SObject describe files, which the
// public projects do not contain. Paths are written relative to the corpus.
// Long answers are hashed per file, so `compare` names the files that differ;
// record again with TZ_BASELINE_FULL=1 to see the answers themselves.
// `run.json` names the Node version, the build and each corpus commit;
// `compare` reports a difference in them but does not fail on it. It fails on
// any record that differs, except in the sections named by `--expect`, which
// a change means to alter; those are listed as expected.
//
// `time` reports, per corpus, the median of each phase over the runs
// (loading, names, typings and the sampled reference questions); the median
// and 95th percentile of single requests (definition, hover, references, a
// keystroke in the largest class and a rewritten field file, each with the
// question that follows); and, from a process of its own, the memory retained
// after loading and after resolving every name of every Apex file. `--json` also writes the
// numbers to a file. `pnpm baseline:time` runs it on two builds alternately.
//
// The corpora are the test fixture of the VS Code extension and public
// projects pinned like those of accuracy.mjs, cloned into the corpora folder
// (default .corpora) on first use. Nothing is written into them; a clone with
// local changes is refused rather than reset.
//
// `compare` counts a record only in A or only in B against its section, so
// `--expect` covers a section a change adds or removes. A key written twice
// in one recording always fails.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

/** Threads of the native build, as the language server uses at most. */
const ENGINE_THREADS = 4;

/**
 * Core of a checkout and how to make a workspace over its Apex engine:
 * `apexFacts` gives the facts of a text without what only one engine keeps,
 * and without declaration ranges, which engines before them lack; the
 * `document symbols` sections record those.
 */
function openCore(checkout) {
	const require = createRequire(import.meta.url);
	const folder = path.resolve(checkout);
	const core = require(path.join(folder, "packages/core/dist/index.js"));
	if (core.extractApexFacts) {
		return {
			core,
			engine: "typescript",
			createWorkspace: () => new core.SemanticWorkspace(),
			apexFacts: (text) =>
				core
					.extractApexFacts(text, new core.SymbolPool())
					.types.map((type) => ({
						...type,
						members: type.members.map(
							({ exposed: _exposed, ...member }) => member,
						),
					})),
		};
	}
	const engine = process.env.TATZEROKO_BUILD === "wasm" ? "wasm" : "native";
	const backend = require(
		path.join(folder, "packages/native/dist/index.js"),
	).loadBackend(engine);
	const runtime = backend.createRuntime(ENGINE_THREADS);
	return {
		core,
		engine,
		createWorkspace: () =>
			new core.HostWorkspace((schema) =>
				runtime.createSemanticWorkspace(schema),
			),
		createDocuments: () => backend.createDocuments(),
		extractFacts: (text) => backend.extractFacts(text),
		apexFacts: (text) =>
			backend
				.extractFacts(text)
				.types.map(({ start: _start, members, ...type }) => ({
					...type,
					members: members.map(
						({ start: _memberStart, end: _end, ...member }) => member,
					),
				})),
	};
}

const FIXTURE = {
	name: "vscode-fixture",
	folder: path.join(
		repositoryRoot,
		"packages/tatzeroko-vscode/test-fixtures/apex-workspace",
	),
};

/** Pinned public projects: Apex-heavy ones as in accuracy.mjs, and LWC. */
const PUBLIC_CORPORA = [
	{
		name: "NPSP",
		repository: "SalesforceFoundation/NPSP",
		commit: "f5072b44781e7f31cb396c6919cfa7d0ead0ec6a",
	},
	{
		name: "NebulaLogger",
		repository: "jongpie/NebulaLogger",
		commit: "b792ac8d8b4eb31b14a164a24951c3cb4125a616",
	},
	{
		name: "apex-recipes",
		repository: "trailheadapps/apex-recipes",
		commit: "2b45b379edd38169e599a496a902e516a61d26c9",
	},
	{
		name: "fflib-apex-common",
		repository: "apex-enterprise-patterns/fflib-apex-common",
		commit: "69ad914b24e1bcbcf5e3f2cb0795c9541895a3a9",
	},
	{
		name: "lwc-recipes",
		repository: "trailheadapps/lwc-recipes",
		commit: "50d63899b65a35f3eee688ba8c7a590fad2f1344",
	},
];

/** Bounds that keep a full record to minutes on the largest corpus. */
const DEFINITIONS_PER_APEX_FILE = 40;
const HOVERS_PER_APEX_FILE = 20;
const REFERENCE_QUERIES_PER_CORPUS = 120;
const POSITIONS_PER_OTHER_FILE = 120;
const INCREMENTAL_FILES = 30;
const INCREMENTAL_OTHER_FILES = 10;
const TRUNCATED_FILES_PER_KIND = 20;
const REFERENCE_QUERIES_FROM_OTHER_FILES = 60;
const SOURCE_MAP_POSITIONS_PER_FILE = 200;

const COMPLETIONS_PER_APEX_FILE = 10;
const SIGNATURES_PER_APEX_FILE = 10;
/** Names per Apex file at which the engine's items are asked for. */
const ITEMS_PER_APEX_FILE = 10;
/** Methods, constructors and triggers per Apex file whose outgoing calls are asked for. */
const CALLERS_PER_APEX_FILE = 5;
/** Names whose prefixes and word starts are asked as workspace symbol queries. */
const WORKSPACE_SYMBOL_NAMES = 20;
/** As many workspace symbols as the server asks for. */
const WORKSPACE_SYMBOL_LIMIT = 256;

const isFull = process.env.TZ_BASELINE_FULL === "1";

function corpora(corporaFolder) {
	const folder = path.resolve(corporaFolder);
	mkdirSync(folder, { recursive: true });
	const clones = PUBLIC_CORPORA.map((corpus) => ({
		name: corpus.name,
		folder: checkout(folder, corpus),
	}));
	return [FIXTURE, ...clones];
}

function checkout(folder, { name, repository, commit }) {
	const root = path.join(folder, name);
	const git = (...gitArgs) =>
		execFileSync(
			"git",
			["-C", root, "-c", "core.hooksPath=/dev/null", ...gitArgs],
			{
				encoding: "utf8",
				stdio: ["ignore", "pipe", "inherit"],
			},
		).trim();
	if (!existsSync(path.join(root, ".git"))) {
		execFileSync(
			"git",
			[
				"clone",
				"-q",
				"--filter=blob:none",
				"--no-checkout",
				`https://github.com/${repository}.git`,
				root,
			],
			{ stdio: "inherit" },
		);
	}
	if (
		git("rev-parse", "HEAD") !== commit ||
		!existsSync(path.join(root, "sfdx-project.json"))
	) {
		git("checkout", "-q", commit);
	}
	if (git("rev-parse", "HEAD") !== commit) {
		throw new Error(`${name}: not at ${commit}`);
	}
	if (git("status", "--porcelain", "--untracked-files=all") !== "") {
		throw new Error(`${name}: ${root} has local changes; delete the clone`);
	}
	return root;
}

/**
 * Loads a corpus with the APIs the language server uses, in sorted file order.
 * The server's order differs, and order decides which of two equal answers
 * wins, so the records describe this order only.
 */
async function load({ core, createWorkspace }, root) {
	const scan = await core.scanWorkspace([root]);
	const workspace = createWorkspace();
	workspace.setModel(scan.model);

	const files = [
		...scan.apexFiles,
		...scan.lwcFiles,
		...scan.sobjectFiles,
		...scan.linkFiles,
	].sort();
	const texts = new Map();
	const updateSignals = [];
	for (const file of files) {
		const text = core.isNamedByPath(file) ? "" : readFileSync(file, "utf8");
		texts.set(file, text);
		updateSignals.push(workspace.update(file, text) ? "1" : "0");
	}

	return { scan, workspace, texts, updateSignals: updateSignals.join("") };
}

async function record(checkout, outFolder, corporaFolder) {
	const opened = openCore(checkout);
	mkdirSync(outFolder, { recursive: true });

	const corpusList = corpora(corporaFolder);
	writeFileSync(
		path.join(outFolder, RUN_FILE),
		`${JSON.stringify(runDescription(checkout, opened.engine), null, 2)}\n`,
	);

	for (const corpus of corpusList) {
		const started = performance.now();
		const lines = await recordCorpus(opened, corpus.folder);
		writeFileSync(
			path.join(outFolder, `${corpus.name}.jsonl`),
			`${lines.join("\n")}\n`,
		);
		console.log(
			`${corpus.name}: ${lines.length} records, ${Math.round(performance.now() - started)} ms`,
		);
	}

	const describedLines = recordDescribed(opened);
	writeFileSync(
		path.join(outFolder, "described.jsonl"),
		`${describedLines.join("\n")}\n`,
	);
	console.log(`described: ${describedLines.length} records`);
}

const RUN_FILE = "run.json";

/** What a record depends on besides the corpora's content. */
function runDescription(checkout, engine) {
	const coreFolder = path.resolve(checkout, "packages/core/dist");
	const coreFiles = [];
	const collect = (folder) => {
		for (const entry of readdirSync(folder, { withFileTypes: true })) {
			const entryPath = path.join(folder, entry.name);
			if (entry.isDirectory()) {
				collect(entryPath);
			} else if (entry.name.endsWith(".js")) {
				coreFiles.push(entryPath);
			}
		}
	};
	collect(coreFolder);

	const coreHash = createHash("sha256");
	for (const file of coreFiles.sort()) {
		coreHash.update(path.relative(coreFolder, file));
		coreHash.update(readFileSync(file));
	}

	return {
		node: process.version,
		core: coreHash.digest("hex").slice(0, 24),
		engine,
		corpora: Object.fromEntries(
			PUBLIC_CORPORA.map(({ name, commit }) => [name, commit]),
		),
	};
}

async function recordCorpus(opened, root) {
	const { core } = opened;
	const lines = [];
	const relative = (value) => value.split(root).join("<root>");
	const write = (section, key, value) => {
		const json = relative(stringify(value));
		const recorded =
			isFull || json.length <= 200 ? JSON.parse(json) : hash(json);
		lines.push(
			JSON.stringify({ section, key: relative(key), value: recorded }),
		);
	};

	const { scan, workspace, texts, updateSignals } = await load(opened, root);
	write("scan", "projects", scan.model.projects);
	write("scan", "files", {
		apex: sorted(scan.apexFiles),
		lwc: sorted(scan.lwcFiles),
		sobject: sorted(scan.sobjectFiles),
		link: sorted(scan.linkFiles),
	});
	write("load", "update signals", updateSignals);
	write("load", "paths", sorted(workspace.paths()));

	recordApex(opened, workspace, scan, texts, write);
	recordWorkspaceSymbols(workspace, (key, value) =>
		write("workspace symbols", key, value),
	);
	await recordReferences(opened, workspace, scan, texts, write);
	await recordIncomingCalls(opened, workspace, scan, texts, write);
	recordMemberImplementations(opened, workspace, scan, texts, write);
	await recordOtherFiles(core, workspace, scan, texts, write);
	recordTruncated(opened, workspace, scan, texts, write);
	recordPaths(core, root, scan, write);

	for (const project of scan.model.projects) {
		const { model, apex, lwc, sobjects, named } = workspace;
		const typings = core.expandTypings(
			core.generateTypings(
				{ model, index: apex, apex, lwc, sobjects, named },
				project,
			),
		);
		write("typings", `${project.root} modules`, typings.modules);
		for (const [file, content] of Object.entries(typings.files).sort()) {
			write("typings", file, content);
		}
		recordSourceMaps(core, typings.files, write);
		write("named", `${project.root} visible`, named.visible(project));
		write("lwc", `${project.root} components`, [...lwc.components(project)]);
	}

	recordIncremental(workspace, scan, texts, write);
	recordOtherIncremental(workspace, scan, texts, write);
	recordModelChanges(core, workspace, scan, texts, write);
	return lines;
}

function recordApex({ apexFacts }, workspace, scan, texts, write) {
	for (const file of sorted(scan.apexFiles)) {
		const text = texts.get(file);
		write("facts", file, apexFacts(text));
		recordApexAnswers(workspace, file, text, (section, value) =>
			write(section, file, value),
		);
	}
}

/**
 * Workspace symbols for queries drawn from the corpus's own declarations:
 * the empty query, one letter, a prefix and the word starts of names spread
 * over every symbol, and a query nothing matches.
 */
function recordWorkspaceSymbols(workspace, write) {
	// An engine from before the question has no symbols to record.
	const apex = workspace.apex;
	if (!apex?.workspaceSymbols) {
		return;
	}
	const ask = (query) =>
		write(`"${query}"`, apex.workspaceSymbols(query, WORKSPACE_SYMBOL_LIMIT));
	// The largest limit both builds take.
	const everySymbol = apex.workspaceSymbols("", 2 ** 32 - 1);
	write("count", everySymbol.items.length);
	const queries = new Set(["", "a", "zzqx"]);
	for (const { name } of spread(everySymbol.items, WORKSPACE_SYMBOL_NAMES)) {
		queries.add(name.slice(0, 3));
		queries.add(name.replace(/[^A-Z]/g, "") || name.slice(0, 1));
	}
	for (const query of [...queries].sort()) {
		ask(query);
	}
}

/** Answers at positions spread over an Apex file's indexed text. */
function recordApexAnswers(workspace, file, text, write) {
	// An engine from before the question has no outline to record.
	const outline = workspace.apex?.documentSymbols?.(file, text);
	if (outline) {
		write("document symbols", outline);
	}
	const code = blankLiterals(text);
	const names = apexNames(code);
	const ask = (offsets, question) =>
		offsets.map((offset) => [
			offset,
			workspace[question](file, text, offset) ?? null,
		]);

	// Starts and ends: an offset touching the end of a name also finds it.
	write(
		"apex definitions",
		ask(
			spread(names, DEFINITIONS_PER_APEX_FILE).flatMap(({ start, end }) => [
				start,
				end,
			]),
			"definitions",
		),
	);
	write(
		"apex hover",
		ask(
			spread(names, HOVERS_PER_APEX_FILE).map(({ start }) => start),
			"apexHover",
		),
	);
	const afterDots = [...code.matchAll(/\w\.(?=[A-Za-z_])/g)].map(
		({ index }) => index + 2,
	);
	// A checkout from before completion and signature help (0.3.2) answers
	// neither, so `baseline:compare --base` can record it.
	if (workspace.apexCompletion) {
		write(
			"apex completion",
			ask(
				[
					...spread(afterDots, COMPLETIONS_PER_APEX_FILE),
					...spread(names, COMPLETIONS_PER_APEX_FILE).map(({ end }) => end),
				],
				"apexCompletion",
			).map(([offset, completion]) => [offset, describeCompletion(completion)]),
		);
	}
	const calls = [...code.matchAll(/\w\(/g)].map(({ index }) => index + 2);
	if (workspace.signatureHelp) {
		write(
			"apex signature help",
			ask(spread(calls, SIGNATURES_PER_APEX_FILE), "signatureHelp").map(
				([offset, help]) => [offset, describeSignatures(help)],
			),
		);
	}
	// An engine from before the question has no items to record.
	const apex = workspace.apex;
	if (apex?.itemsAt) {
		write(
			"apex items",
			spread(names, ITEMS_PER_APEX_FILE).map(({ start }) => [
				start,
				apex.itemsAt(file, text, start),
			]),
		);
	}
	// An engine from before the question has no outgoing calls to record.
	if (outline && apex?.callsFrom) {
		const callers = [];
		const visit = (symbols) => {
			for (const symbol of symbols) {
				if (["method", "constructor", "trigger"].includes(symbol.kind)) {
					callers.push(symbol.nameOffset);
				}
				visit(symbol.children ?? []);
			}
		};
		visit(outline.items);
		write(
			"apex outgoing calls",
			spread(callers, CALLERS_PER_APEX_FILE).map((offset) => {
				const [found] = apex
					.itemsAt(file, text, offset)
					.items.filter(({ item }) => item.file === file);
				const calls = found && apex.callsFrom(found.item.key, text);
				return [offset, calls ? describeCalls(calls) : null];
			}),
		);
	}
	if (apex?.supertypes && outline) {
		recordTypeHierarchy(apex, file, text, outline.items, write);
	}
}

/**
 * Each type of an outline, at its name: its supertypes and subtypes, by the
 * key `itemsAt` prepares there, and its implementations.
 */
function recordTypeHierarchy(apex, file, text, symbols, write) {
	const typeKinds = new Set(["class", "interface", "enum", "trigger"]);
	const types = [];
	const collect = (list) => {
		for (const symbol of list) {
			if (typeKinds.has(symbol.kind)) {
				types.push(symbol.nameOffset);
			}
			collect(symbol.children ?? []);
		}
	};
	collect(symbols);
	write(
		"apex type hierarchy",
		types.map((offset) => {
			const prepared = apex.itemsAt(file, text, offset).items;
			const key = prepared.length === 1 ? prepared[0].item.key : undefined;
			return [
				offset,
				key
					? {
							supertypes: apex.supertypes(key) ?? null,
							subtypes: apex.subtypes(key) ?? null,
						}
					: null,
			];
		}),
	);
	write(
		"apex implementations",
		types.map((offset) => [
			offset,
			apex.implementationsAt(file, text, offset) ?? null,
		]),
	);
}

/** Outgoing calls with each declaration named by its file and offset. */
function describeCalls(calls) {
	const place = (item) => `${item.file}@${item.nameOffset}`;
	return {
		items: calls.items.map(({ item, class: certainty, via, sites }) =>
			[certainty, place(item), via ? `via ${place(via)}` : "", sites.join(",")]
				.filter(Boolean)
				.join(" "),
		),
		ambiguous: calls.ambiguous.map(
			({ site, candidates }) => `${site}: ${candidates.map(place).join(" ")}`,
		),
		unresolved: calls.unresolved.map(
			({ site, written }) => `${site} ${written}`,
		),
		outside: calls.outside,
		complete: calls.complete,
	};
}

/** A completion in one shape, whichever engine gave it. */
function describeCompletion(completion) {
	return (
		completion && {
			context: completion.context,
			replace: completion.replace ?? {
				offset: completion.replaceOffset,
				length: completion.replaceLength,
			},
			unresolved: completion.unresolved,
			items: completion.items
				.map(({ label, kind, detail }) => [label, kind, detail ?? null])
				.sort((left, right) => (String(left) < String(right) ? -1 : 1)),
		}
	);
}

/** Signature help in one shape, whichever engine gave it. */
function describeSignatures(help) {
	return (
		help && {
			active: [help.activeSignature, help.activeParameter],
			signatures: help.signatures.map(
				({ label, parameters, declared, file, offset }) => [
					label,
					parameters,
					declared?.file ?? file,
					declared?.offset ?? offset,
				],
			),
		}
	);
}

/**
 * References asked from a sample of declarations: Apex types and members, and
 * the start of each component script. Each is a file and a name's offset.
 */
function referenceQueries(apexFacts, scan, texts) {
	const candidates = [];
	for (const file of sorted(scan.apexFiles)) {
		for (const type of apexFacts(texts.get(file))) {
			candidates.push([file, type.offset]);
			for (const member of type.members) {
				candidates.push([file, member.offset]);
			}
		}
	}
	for (const file of sorted(scan.lwcFiles).filter((file) =>
		file.endsWith(".js"),
	)) {
		candidates.push([file, 0]);
	}

	return spread(candidates, REFERENCE_QUERIES_PER_CORPUS).map(
		([file, offset]) => [
			file,
			offset === 0 ? 0 : identifierAt(texts.get(file), offset),
		],
	);
}

/**
 * The implementations of methods and properties, at the name of each of
 * `REFERENCE_QUERIES_PER_CORPUS` spread over the corpus, as references are
 * sampled. An engine from before the question records none.
 */
function recordMemberImplementations(
	{ apexFacts },
	workspace,
	scan,
	texts,
	write,
) {
	const apex = workspace.apex;
	if (!apex?.implementationsAt) {
		return;
	}
	const members = [];
	for (const file of sorted(scan.apexFiles)) {
		for (const type of apexFacts(texts.get(file))) {
			for (const member of type.members) {
				if (member.kind === "method" || member.kind === "property") {
					members.push([file, member.offset]);
				}
			}
		}
	}
	for (const [file, offset] of spread(members, REFERENCE_QUERIES_PER_CORPUS)) {
		write(
			"apex member implementations",
			`${file}@${offset}`,
			apex.implementationsAt(file, texts.get(file), offset) ?? null,
		);
	}
}

async function recordReferences(
	{ core, apexFacts },
	workspace,
	scan,
	texts,
	write,
) {
	const readText = async (file) =>
		texts.get(file) ?? readFileSync(file, "utf8");
	for (const [file, nameOffset] of referenceQueries(apexFacts, scan, texts)) {
		const report = await workspace.references(
			file,
			texts.get(file),
			nameOffset,
			readText,
		);
		write("references", `${file}@${nameOffset}`, report);
	}
	for (const file of sorted(scan.lwcFiles).filter((file) =>
		file.endsWith(".js"),
	)) {
		write("component uses", file, workspace.componentUses(file));
	}

	// Labels, fields, objects and component attributes, from where they are
	// declared or used outside Apex.
	const otherCandidates = [];
	for (const file of sorted(
		new Set([...scan.linkFiles, ...scan.sobjectFiles, ...scan.lwcFiles]),
	)) {
		const text = texts.get(file);
		const offsets = scan.lwcFiles.includes(file)
			? wordStarts(text)
			: core.metadataLinks(file, text).map(({ offset }) => offset);
		for (const offset of offsets) {
			otherCandidates.push([file, offset]);
		}
	}
	for (const [file, offset] of spread(
		otherCandidates,
		REFERENCE_QUERIES_FROM_OTHER_FILES,
	)) {
		const report = await workspace.references(
			file,
			texts.get(file),
			offset,
			readText,
		);
		write("references", `${file}@${offset}`, report);
	}
}

/**
 * Incoming calls of the methods and constructors among the reference
 * queries, asked through the host as an editor asks them.
 */
async function recordIncomingCalls(
	{ apexFacts },
	workspace,
	scan,
	texts,
	write,
) {
	// An engine or host from before the question has no calls to record.
	const apex = workspace.apex;
	if (!apex?.itemsAt || !workspace.incomingCalls) {
		return;
	}
	const readText = async (file) =>
		texts.get(file) ?? readFileSync(file, "utf8");
	for (const [file, nameOffset] of referenceQueries(apexFacts, scan, texts)) {
		const text = texts.get(file);
		if (!file.endsWith(".cls") && !file.endsWith(".trigger")) {
			continue;
		}
		const [found] = apex
			.itemsAt(file, text, nameOffset)
			.items.filter(({ item }) => item.file === file);
		if (!found || !["method", "constructor"].includes(found.item.kind)) {
			continue;
		}
		const report = await workspace.incomingCalls(found.item.key, readText);
		write(
			"incoming calls",
			`${file}@${nameOffset}`,
			report ? describeIncoming(report) : null,
		);
	}
}

/** Incoming calls with each caller named by its file and offset. */
function describeIncoming(report) {
	const place = (item) => `${item.file}@${item.nameOffset}`;
	const offsets = (spans) => spans.map(({ offset }) => offset).join(",");
	return {
		callers: report.callers.map((caller) =>
			[
				place(caller.caller),
				caller.confirmed.length > 0 && `confirmed ${offsets(caller.confirmed)}`,
				...caller.possible.map(
					({ via, site }) =>
						`possible ${site.offset} via ${typeof via === "string" ? via : place(via)}`,
				),
				caller.ambiguous.length > 0 && `ambiguous ${offsets(caller.ambiguous)}`,
				caller.incomplete.length > 0 &&
					`incomplete ${offsets(caller.incomplete)}`,
			]
				.filter(Boolean)
				.join(" "),
		),
		complete: report.complete,
		...(report.stale ? { stale: report.stale } : {}),
	};
}

async function recordOtherFiles(core, workspace, scan, texts, write) {
	const readText = async (file) =>
		texts.get(file) ?? readFileSync(file, "utf8");

	for (const file of sorted(scan.lwcFiles)) {
		const text = texts.get(file);
		write("lwc entry", file, workspace.lwc.entry(file));
		const offsets = spread(wordStarts(text), POSITIONS_PER_OTHER_FILE);
		write(
			"definitions",
			file,
			offsets.map((offset) => [
				offset,
				workspace.definitions(file, text, offset),
			]),
		);
		write(
			"module at",
			file,
			offsets.map((offset) => [offset, workspace.moduleAt(file, text, offset)]),
		);

		if (file.endsWith(".html")) {
			const hovers = [];
			const completions = [];
			for (const offset of offsets) {
				hovers.push([
					offset,
					await workspace.templateHover(file, text, offset, readText),
				]);
				completions.push([
					offset,
					core.completeInTemplate(
						workspace.lwc,
						workspace.model,
						file,
						text,
						offset,
					),
				]);
			}
			write("template hover", file, hovers);
			write("template completion", file, completions);
		}
	}

	// Object and field files may be both: each is read once.
	for (const file of sorted(
		new Set([...scan.linkFiles, ...scan.sobjectFiles]),
	)) {
		const text = texts.get(file);
		const links = core.metadataLinks(file, text);
		write("links", file, links);
		const offsets = [
			...links.map(({ offset }) => offset),
			...spread(wordStarts(text), POSITIONS_PER_OTHER_FILE),
		];
		write(
			"definitions",
			file,
			spread(offsets, POSITIONS_PER_OTHER_FILE).map((offset) => [
				offset,
				workspace.definitions(file, text, offset),
			]),
		);
		for (const target of new Set(links.map((link) => link.target))) {
			write("link uses", `${file} ${target}`, workspace.links.usesOf(target));
		}
	}
}

/**
 * Answers on copies of files cut at a third and two thirds, as while typing:
 * unbalanced brackets, unterminated strings and comments, half a template.
 * Apex copies are indexed as they are asked about, as an open document is.
 */
function recordTruncated({ core, apexFacts }, workspace, scan, texts, write) {
	// Distinct cuts only, so that no key repeats; empty files have none.
	const cuts = (text) =>
		text.length < 3
			? []
			: [Math.floor(text.length / 3), Math.floor((text.length * 2) / 3)];

	for (const file of spread(sorted(scan.apexFiles), TRUNCATED_FILES_PER_KIND)) {
		const text = texts.get(file);
		for (const cut of cuts(text)) {
			const truncated = text.slice(0, cut);
			const key = `${file}@${cut}`;
			write("truncated facts", key, apexFacts(truncated));
			workspace.update(file, truncated);
			recordApexAnswers(workspace, file, truncated, (section, value) =>
				write(`truncated ${section}`, key, value),
			);
		}
		workspace.update(file, text);
	}

	const otherFiles = sorted(
		new Set([...scan.lwcFiles, ...scan.linkFiles, ...scan.sobjectFiles]),
	);
	for (const file of spread(otherFiles, TRUNCATED_FILES_PER_KIND)) {
		const text = texts.get(file);
		for (const cut of cuts(text)) {
			const truncated = text.slice(0, cut);
			const key = `${file}@${cut}`;
			const offsets = spread(wordStarts(truncated), POSITIONS_PER_OTHER_FILE);
			write(
				"truncated definitions",
				key,
				offsets.map((offset) => [
					offset,
					workspace.definitions(file, truncated, offset),
					workspace.moduleAt(file, truncated, offset),
				]),
			);
			if (file.endsWith(".html")) {
				write(
					"truncated template completion",
					key,
					offsets.map((offset) =>
						core.completeInTemplate(
							workspace.lwc,
							workspace.model,
							file,
							truncated,
							offset,
						),
					),
				);
			}
		}
	}
}

/** Which paths a watcher passes on, for the corpus's files and edge cases. */
function recordPaths(core, root, scan, write) {
	const scanned = sorted(
		new Set([
			...scan.apexFiles,
			...scan.lwcFiles,
			...scan.sobjectFiles,
			...scan.linkFiles,
		]),
	);
	write(
		"relevant paths",
		"scanned",
		scanned
			.map((file) => (core.isRelevantPath(root, file) ? "1" : "0"))
			.join(""),
	);

	const syntheticPaths = [
		"force-app/main/default/classes/New.cls",
		"node_modules/pkg/classes/A.cls",
		".sfdx/tools/sobjects/standardObjects/Account.cls",
		".sfdx/tools/sobjects/customObjects/Thing__c.cls",
		".sfdx/other/A.cls",
		"force-app/main/default/lwc/widget/__tests__/widget.test.js",
		"force-app/main/default/lwc/widget/widget.js",
		"force-app/main/default/labels/CustomLabels.labels-meta.xml",
		"sfdx-project.json",
		"README.md",
	];
	write(
		"relevant paths",
		"synthetic",
		syntheticPaths.map((relativePath) => [
			relativePath,
			core.isRelevantPath(root, `${root}/${relativePath}`),
		]),
	);
}

/** The original position of sampled generated positions, for each map. */
function recordSourceMaps(core, files, write) {
	for (const [file, content] of Object.entries(files).sort()) {
		const map = files[`${file}.map`];
		if (map === undefined) {
			continue;
		}

		const positions = [];
		const lines = content.split("\n");
		for (let line = 0; line < lines.length; line++) {
			for (const match of lines[line].matchAll(/[\w$]+/g)) {
				positions.push([line, match.index]);
			}
		}
		write(
			"source map",
			file,
			spread(positions, SOURCE_MAP_POSITIONS_PER_FILE).map(([line, column]) => [
				line,
				column,
				core.originalPosition(map, line, column),
			]),
		);
	}
}

/**
 * Edits that keep declarations, edits that change them, and a removal, each
 * undone, with the answers before and after.
 */
function recordIncremental(workspace, scan, texts, write) {
	const files = spread(sorted(scan.apexFiles), INCREMENTAL_FILES);
	for (const file of files) {
		const text = texts.get(file);
		const steps = [
			["body", `${text}\n// baseline edit\n`],
			[
				"declaration",
				`${text}\nclass BaselineAdded { void baselineMethod() {} }\n`,
			],
			["restore", text],
		];
		for (const [step, edited] of steps) {
			workspace.update(file, edited);
			recordApexAnswers(workspace, file, edited, (section, value) =>
				write(`incremental ${section}`, `${file} ${step}`, value),
			);
			if (step !== "body") {
				recordAddedSymbols(workspace, (value) =>
					write("incremental workspace symbols", `${file} ${step}`, value),
				);
			}
		}
	}

	if (files.length > 0) {
		const [file] = files;
		const text = texts.get(file);
		workspace.remove(file);
		write("incremental", "after remove", {
			definitions: workspace.definitions(file, text, identifierAt(text, 0)),
			paths: sorted(workspace.paths()).length,
		});
		workspace.update(file, text);
		recordApexAnswers(workspace, file, text, (section, value) =>
			write(`incremental ${section}`, `${file} re-add`, value),
		);
		recordWorkspaceSymbols(workspace, (key, value) =>
			write("incremental workspace symbols", `re-add ${key}`, value),
		);
	}
}

/** The symbols the incremental declaration edit adds, listed or not. */
function recordAddedSymbols(workspace, write) {
	const apex = workspace.apex;
	if (apex?.workspaceSymbols) {
		write(
			["BaselineAdded", "baselineMethod"].map((query) =>
				apex.workspaceSymbols(query, WORKSPACE_SYMBOL_LIMIT),
			),
		);
	}
}

/**
 * LWC and metadata files edited, removed and added again, with the answers
 * that depend on them.
 */
function recordOtherIncremental(workspace, scan, texts, write) {
	const files = spread(
		sorted(new Set([...scan.lwcFiles, ...scan.linkFiles])),
		INCREMENTAL_OTHER_FILES,
	);
	const answersAt = (file, text) =>
		spread(wordStarts(text), 10).map((offset) =>
			workspace.definitions(file, text, offset),
		);

	for (const file of files) {
		const text = texts.get(file);
		const edited = `${text}\n`;
		const steps = [];
		steps.push([
			"edit",
			workspace.update(file, edited),
			answersAt(file, edited),
		]);
		steps.push([
			"restore",
			workspace.update(file, text),
			answersAt(file, text),
		]);
		workspace.remove(file);
		steps.push([
			"remove",
			sorted(workspace.paths()).length,
			answersAt(file, text),
			workspace.lwc.entry(file) !== undefined,
		]);
		steps.push(["re-add", workspace.update(file, text), answersAt(file, text)]);
		write("incremental other", file, steps);
	}
}

/** The same model set again, and manifests with problems. */
function recordModelChanges(core, workspace, scan, texts, write) {
	const [file] = sorted(scan.apexFiles);
	const answers = () =>
		file === undefined
			? []
			: spread(wordStarts(texts.get(file)), 20).map((offset) =>
					workspace.definitions(file, texts.get(file), offset),
				);

	workspace.setModel(scan.model);
	write("model", "answers after the model is set again", answers());

	const manifests = [
		"",
		"not json",
		"[]",
		"{}",
		'{"packageDirectories":[]}',
		'{"packageDirectories":[{"path":"../outside"}]}',
		'{"packageDirectories":[{"package":"NoPath"}]}',
		'{"namespace":7,"packageDirectories":[{"path":"app","package":"App","dependencies":[{"package":"Lib@1.0.0-1"},{"package":"04t000000000001AAA"},{"package":"Alias"},{"versionNumber":"1"}]}],"packageAliases":{"Alias":"04t000000000002AAA","Lib@1.0.0-1":"04t000000000003AAA","Bad":5}}',
	];
	write(
		"manifests",
		"parsed",
		manifests.map((manifest) =>
			core.parseProject("/m/sfdx-project.json", manifest),
		),
	);
}

/**
 * Standard objects described by Salesforce's extension, which none of the
 * pinned projects contains, so they are written here.
 */
function recordDescribed({ core, createWorkspace }) {
	const lines = [];
	const write = (section, key, value) => {
		lines.push(
			JSON.stringify({ section, key, value: JSON.parse(stringify(value)) }),
		);
	};

	const describeFolder = "/w/.sfdx/tools/sobjects/standardObjects";
	const query = "/w/app/classes/Q.cls";
	const files = {
		[`${describeFolder}/Contact.cls`]: [
			"global class Contact {",
			"    global Id Id;",
			"    global Account Account;",
			"    global Id AccountId;",
			"    global String FirstName;",
			"    global SObject Owner;",
			"}",
		].join("\n"),
		[`${describeFolder}/Account.cls`]: [
			"global class Account {",
			"    global String Name;",
			"    global String AccountNumber;",
			"    global List<Contact> Contacts;",
			"}",
		].join("\n"),
		[query]: [
			"public class Q {",
			"\tvoid q() {",
			"\t\tList<Contact> found = [SELECT FirstName, Account.Name, Account.AccountNumber, Owner.Name,",
			"\t\t\t(SELECT Name FROM Contacts) FROM Contact c WHERE Account.AccountNumber != NULL];",
			"\t\tContact one = found[0];",
			"\t\tString name = one.Account.Name + one.FirstName;",
			"\t\tAccount account = new Account(Name = 'x');",
			"\t}",
			"}",
		].join("\n"),
		"/w/app/lwc/card/card.js": [
			"import { LightningElement, api } from 'lwc';",
			"import NAME from '@salesforce/schema/Account.Name';",
			"import FIRST from '@salesforce/schema/Contact.FirstName';",
			"import ACCOUNT_NAME from '@salesforce/schema/Contact.Account.Name';",
			"export default class Card extends LightningElement { @api recordId; }",
		].join("\n"),
	};

	const workspace = createWorkspace();
	const project = core.parseProject(
		"/w/sfdx-project.json",
		'{"packageDirectories":[{"path":"app"}]}',
	);
	workspace.setModel(new core.WorkspaceModel([project]));
	for (const [file, text] of Object.entries(files)) {
		write("update", file, workspace.update(file, text));
	}

	for (const [file, text] of Object.entries(files)) {
		const offsets = identifierStarts(text);
		write(
			"definitions",
			file,
			offsets.map((offset) => [
				offset,
				workspace.definitions(file, text, offset),
			]),
		);
	}
	write(
		"apex hover",
		query,
		identifierStarts(files[query]).map((offset) => [
			offset,
			workspace.apexHover(query, files[query], offset),
		]),
	);

	const { model, apex, lwc, sobjects, named } = workspace;
	const typings = core.expandTypings(
		core.generateTypings(
			{ model, index: apex, apex, lwc, sobjects, named },
			project,
		),
	);
	for (const [file, content] of Object.entries(typings.files).sort()) {
		write("typings", file, content);
	}

	workspace.remove(`${describeFolder}/Account.cls`);
	write(
		"definitions after removing Account",
		query,
		identifierStarts(files[query]).map((offset) =>
			workspace.definitions(query, files[query], offset),
		),
	);
	return lines;
}

/** Identifiers, spread over every Apex file, asked one at a time. */
const TIMED_QUESTIONS = 3000;
/** Typed into a method of the largest class, one character per keystroke. */
const TYPED_STATEMENT = "\n\t\tInteger typedByBaseline = 1;";
const SOBJECT_EDITS = 20;

async function time(checkout, runs, corporaFolder, jsonFile) {
	const opened = openCore(checkout);
	const { core, apexFacts } = opened;
	const results = {};
	for (const corpus of corpora(corporaFolder)) {
		const phases = { load: [], names: [], typings: [], references: [] };
		const requests = {
			definition: [],
			hover: [],
			"one reference search": [],
			keystroke: [],
			"sobject edit": [],
		};
		for (let run = 0; run < runs; run++) {
			let started = performance.now();
			const { scan, workspace, texts } = await load(opened, corpus.folder);
			phases.load.push(performance.now() - started);

			started = performance.now();
			for (const file of scan.apexFiles) {
				const text = texts.get(file);
				for (const { start } of spread(
					apexNames(blankLiterals(text)),
					DEFINITIONS_PER_APEX_FILE,
				)) {
					workspace.definitions(file, text, start);
				}
			}
			phases.names.push(performance.now() - started);

			started = performance.now();
			for (const project of scan.model.projects) {
				const { model, apex, lwc, sobjects, named } = workspace;
				core.generateTypings(
					{ model, index: apex, apex, lwc, sobjects, named },
					project,
				);
			}
			phases.typings.push(performance.now() - started);

			const queries = referenceQueries(apexFacts, scan, texts);
			started = performance.now();
			const readText = async (file) =>
				texts.get(file) ?? readFileSync(file, "utf8");
			for (const [file, nameOffset] of queries) {
				const asked = performance.now();
				await workspace.references(file, texts.get(file), nameOffset, readText);
				requests["one reference search"].push(performance.now() - asked);
			}
			phases.references.push(performance.now() - started);

			timeQuestions(workspace, scan, texts, requests);
			timeKeystrokes(opened, workspace, scan, texts, requests.keystroke);
			timeSobjectEdits(workspace, scan, texts, requests["sobject edit"]);
		}

		const metrics = {};
		for (const [phase, samples] of Object.entries(phases)) {
			metrics[`${phase} ms`] = median(samples);
		}
		for (const [request, samples] of Object.entries(requests)) {
			// A corpus without field files or a method to type in has none.
			if (samples.length > 0) {
				metrics[`${request} p50 ms`] = median(samples);
				metrics[`${request} p95 ms`] = percentile(samples, 0.95);
			}
		}
		Object.assign(metrics, retainedMemory(checkout, corpus.folder));
		results[corpus.name] = metrics;

		const medians = Object.entries(phases).map(
			([phase, samples]) => `${phase} ${median(samples).toFixed(0)} ms`,
		);
		console.log(`${corpus.name}: ${medians.join(", ")}`);
		for (const [name, value] of Object.entries(metrics)) {
			if (!Object.hasOwn(phases, name.replace(/ ms$/, ""))) {
				console.log(`  ${name}: ${value.toFixed(3)}`);
			}
		}
	}
	if (jsonFile) {
		writeFileSync(jsonFile, `${JSON.stringify(results, null, 2)}\n`);
	}
}

/** Definition and hover at identifiers spread over every Apex file. */
function timeQuestions(workspace, scan, texts, requests) {
	const places = sorted(scan.apexFiles).flatMap((file) =>
		apexNames(blankLiterals(texts.get(file))).map(({ start }) => [file, start]),
	);
	for (const [file, start] of spread(places, TIMED_QUESTIONS)) {
		for (const [request, question] of [
			["definition", "definitions"],
			["hover", "apexHover"],
		]) {
			const asked = performance.now();
			workspace[question](file, texts.get(file), start);
			requests[request].push(performance.now() - asked);
		}
	}
}

/**
 * A statement typed at the end of a method of the largest class, each
 * character applied to a document store and indexed from it, as the server
 * does for an open document, and then one question there. A checkout without
 * the Rust engine has no store to time.
 */
function timeKeystrokes(opened, workspace, scan, texts, samples) {
	if (!opened.createDocuments) {
		return;
	}
	const classes = scan.apexFiles
		.filter((file) => file.endsWith(".cls"))
		.sort(
			(first, second) => texts.get(second).length - texts.get(first).length,
		);
	for (const file of classes) {
		const text = texts.get(file);
		const method = opened
			.extractFacts(text)
			.types.flatMap((type) => type.members)
			.find(
				(member) => member.kind === "method" && text[member.end - 1] === "}",
			);
		if (!method) {
			continue;
		}
		const insertAt = method.end - 1;
		const questionAt = apexNames(blankLiterals(text.slice(0, insertAt))).at(
			-1,
		).start;
		const documents = opened.createDocuments();
		documents.open(file, 1, text);
		for (let length = 1; length <= TYPED_STATEMENT.length; length++) {
			const offset = insertAt + length - 1;
			const typed = `${text.slice(0, insertAt)}${TYPED_STATEMENT.slice(0, length)}${text.slice(insertAt)}`;
			const started = performance.now();
			documents.change(file, length + 1, [
				{ range: [offset, offset], text: TYPED_STATEMENT[length - 1] },
			]);
			workspace.update(file, typed, (indexed) =>
				workspace.apex.updateFileFromDocument(file, documents, {
					file: indexed,
					text: typed,
				}),
			);
			workspace.definitions(file, typed, questionAt);
			samples.push(performance.now() - started);
		}
		documents.dispose();
		workspace.update(file, text);
		return;
	}
}

/**
 * A field file of the object Apex names most, rewritten, then the sampled
 * names of the class that names it most resolved.
 */
function timeSobjectEdits(workspace, scan, texts, samples) {
	const fields = new Map();
	for (const file of sorted(scan.sobjectFiles)) {
		const object = /\/objects\/([^/]+)\/fields\/[^/]+\.field-meta\.xml$/.exec(
			file,
		)?.[1];
		if (object && !fields.has(object)) {
			fields.set(object, file);
		}
	}
	const mentions = new Map();
	for (const file of sorted(scan.apexFiles)) {
		for (const [word] of blankLiterals(texts.get(file)).matchAll(/\w+/g)) {
			if (fields.has(word)) {
				const uses = mentions.get(word) ?? new Map();
				uses.set(file, (uses.get(file) ?? 0) + 1);
				mentions.set(word, uses);
			}
		}
	}
	const total = (uses) => [...uses.values()].reduce((sum, n) => sum + n, 0);
	const [busiest] = [...mentions].sort(
		([, first], [, second]) => total(second) - total(first),
	);
	if (!busiest) {
		return;
	}
	const [object, uses] = busiest;
	const field = fields.get(object);
	const [[user]] = [...uses].sort(([, first], [, second]) => second - first);
	const names = spread(
		apexNames(blankLiterals(texts.get(user))),
		DEFINITIONS_PER_APEX_FILE,
	);
	for (let edit = 1; edit <= SOBJECT_EDITS; edit++) {
		const written = `${texts.get(field)}${"\n".repeat(edit % 2)}`;
		const started = performance.now();
		workspace.update(field, written);
		for (const { start } of names) {
			workspace.definitions(user, texts.get(user), start);
		}
		samples.push(performance.now() - started);
	}
	workspace.update(field, texts.get(field));
}

/** The memory a corpus keeps, measured in a process of its own. */
function retainedMemory(checkout, root) {
	const output = execFileSync(
		process.execPath,
		["--expose-gc", fileURLToPath(import.meta.url), "heap", checkout, root],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
	);
	return JSON.parse(output);
}

/**
 * Loads a corpus with its declarations, then resolves every name of each file, and
 * prints what the process retains after each: JavaScript's heap and buffers,
 * the Rust engine's own count, and the resident size.
 */
async function measureHeap(checkout, root) {
	const opened = openCore(checkout);
	const { scan, workspace, texts } = await load(opened, root);
	const typings = scan.model.projects.map((project) => {
		const { model, apex, lwc, sobjects, named } = workspace;
		return opened.core.generateTypings(
			{ model, index: apex, apex, lwc, sobjects, named },
			project,
		);
	});
	const metrics = {};
	const sample = async (when) => {
		for (let pass = 0; pass < 3; pass++) {
			await new Promise((resolve) => setImmediate(resolve));
			globalThis.gc();
		}
		const { heapUsed, external, rss } = process.memoryUsage();
		const engine = Object.values(workspace.apex?.memory?.() ?? {}).reduce(
			(sum, bytes) => sum + bytes,
			0,
		);
		metrics[`${when} js MiB`] = (heapUsed + external) / 1048576;
		metrics[`${when} engine MiB`] = engine / 1048576;
		metrics[`${when} rss MiB`] = rss / 1048576;
	};

	await sample("loaded");
	for (const file of sorted(scan.apexFiles)) {
		const text = texts.get(file);
		// Each name once per file: asking at every use of it takes minutes on
		// a large test class and retains nothing more.
		const asked = new Set();
		for (const { start, end } of apexNames(blankLiterals(text))) {
			const name = text.slice(start, end).toLowerCase();
			if (!asked.has(name)) {
				asked.add(name);
				workspace.definitions(file, text, start);
			}
		}
	}
	await sample("resolved");
	// The declarations are part of what is retained, so keep them till here.
	if (typings.length !== scan.model.projects.length) {
		throw new Error("declarations were not kept");
	}
	process.stdout.write(JSON.stringify(metrics));
}

/**
 * Lists the records that differ between two recordings. True when none does,
 * apart from records in `expectedSections`, which are listed as expected.
 */
function compare(folderA, folderB, expectedSections = new Set()) {
	let isSame = true;
	const recordedSections = new Set();
	const names = new Set([...readdirSync(folderA), ...readdirSync(folderB)]);
	names.delete(RUN_FILE);
	const runOf = (folder) =>
		existsSync(path.join(folder, RUN_FILE))
			? JSON.parse(readFileSync(path.join(folder, RUN_FILE), "utf8"))
			: {};
	const runA = runOf(folderA);
	const runB = runOf(folderB);
	for (const field of ["node", "core", "engine", "corpora"]) {
		if (stringify(runA[field]) !== stringify(runB[field])) {
			console.log(
				`note: ${field} differs: ${stringify(runA[field])} vs ${stringify(runB[field])}`,
			);
		}
	}

	for (const name of [...names].sort()) {
		const read = (folder) =>
			existsSync(path.join(folder, name))
				? readFileSync(path.join(folder, name), "utf8").trim().split("\n")
				: [];
		const linesA = read(folderA);
		const linesB = read(folderB);
		const recordsB = new Map(linesB.map((line) => [keyOf(line), line]));
		const differences = [];
		// A corpus one recording lacks is never what a change means.
		for (const [side, folder] of [
			["A", folderA],
			["B", folderB],
		]) {
			if (!existsSync(path.join(folder, name))) {
				differences.push({ section: undefined, text: `no ${name} in ${side}` });
			}
		}
		for (const line of linesA) {
			const lineB = recordsB.get(keyOf(line));
			if (lineB !== line) {
				const text =
					lineB === undefined ? `only in A: ${keyOf(line)}` : keyOf(line);
				differences.push({ section: sectionOf(line), text });
			}
			recordsB.delete(keyOf(line));
		}
		for (const [key, line] of recordsB) {
			differences.push({ section: sectionOf(line), text: `only in B: ${key}` });
		}
		// A record written twice would hide behind its key; no section can
		// expect that. Records only in one recording count against their
		// section above, so a batch that adds a section can expect it.
		for (const [side, lines] of [
			["A", linesA],
			["B", linesB],
		]) {
			for (const key of writtenTwice(lines)) {
				differences.push({
					section: undefined,
					text: `written twice in ${side}: ${key}`,
				});
			}
		}
		const unexpected = differences.filter(
			({ section }) => !expectedSections.has(section),
		);
		const verdict =
			differences.length === 0
				? "same"
				: unexpected.length === 0
					? "EXPECTED"
					: "DIFF";
		console.log(
			`${verdict} ${name}: ${linesA.length} vs ${linesB.length} records, ${unexpected.length} unexpected and ${differences.length - unexpected.length} expected differences`,
		);
		// Unexpected ones first: they are what a reader must look at.
		const listed = [
			...unexpected,
			...differences.filter(({ section }) => expectedSections.has(section)),
		];
		for (const { section, text } of listed.slice(0, 20)) {
			console.log(
				`  ${expectedSections.has(section) ? "expected " : ""}${text}`,
			);
		}
		isSame &&= unexpected.length === 0;
		for (const line of [...linesA, ...linesB]) {
			recordedSections.add(sectionOf(line));
		}
	}
	for (const section of expectedSections) {
		if (!recordedSections.has(section)) {
			console.log(`note: no recording has a section "${section}"`);
		}
	}
	return isSame;
}

function sectionOf(line) {
	return JSON.parse(line).section;
}

/** Keys of the records written more than once, each once. */
function writtenTwice(lines) {
	const seen = new Set();
	const twice = new Set();
	for (const line of lines) {
		const key = keyOf(line);
		if (seen.has(key)) {
			twice.add(key);
		}
		seen.add(key);
	}
	return twice;
}

/** Section and key of a record, which identify it within a corpus. */
function keyOf(line) {
	const { section, key } = JSON.parse(line);
	return `${section} ${key}`;
}

/** Apex with comments and strings blanked, every offset kept. */
const blankLiterals = (text) =>
	text.replace(
		/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:\\.|[^'\\\n])*'?/g,
		(literal) => literal.replace(/[^\n]/g, " "),
	);

/** Words that name nothing in Apex, so asking about them says little. */
const KEYWORDS =
	/^(public|private|protected|global|static|final|class|interface|enum|void|new|return|if|else|for|while|do|try|catch|finally|throw|null|true|false|this|with|without|sharing|extends|implements|virtual|override|abstract|instanceof|select|from|where|and|or|not|limit|order|by|in|get|set|insert|update|delete|upsert)$/i;

/** The names in Apex whose comments and strings are blanked. */
const apexNames = (code) =>
	[...code.matchAll(/[A-Za-z_]\w*/g)]
		.filter(([name]) => !KEYWORDS.test(name))
		.map(({ 0: name, index }) => ({ start: index, end: index + name.length }));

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

function sorted(items) {
	return [...items].sort();
}

/** Start of the identifier at or after an offset. */
function identifierAt(text, offset) {
	const match = /[A-Za-z_$][\w$]*/g;
	match.lastIndex = offset;
	return match.exec(text)?.index ?? offset;
}

/** Inside each word, which may span `.`, `:`, `/` and `-`. */
function wordStarts(text) {
	return [...text.matchAll(/[A-Za-z_$@<][\w$.:/-]*/g)].map(
		(match) => match.index + 1,
	);
}

/** The start of each identifier, including those after a `.`. */
function identifierStarts(text) {
	return [...text.matchAll(/[A-Za-z_$][\w$]*/g)].map((match) => match.index);
}

/** JSON with maps, sets and typed arrays written out, and projects by root. */
function stringify(value) {
	return JSON.stringify(value ?? null, (key, item) => {
		// Units point back at their project: name it by its root instead.
		if (key === "project" && typeof item?.root === "string") {
			return { root: item.root };
		}
		if (item instanceof Map) {
			return { map: [...item] };
		}
		if (item instanceof Set) {
			return { set: [...item] };
		}
		if (ArrayBuffer.isView(item)) {
			return { typed: Array.from(item) };
		}
		return item;
	});
}

const hash = (text) =>
	`sha256:${createHash("sha256").update(text).digest("hex").slice(0, 24)}`;

function median(samples) {
	return percentile(samples, 0.5);
}

function percentile(samples, share) {
	const ordered = [...samples].sort((first, second) => first - second);
	return ordered[
		Math.min(ordered.length - 1, Math.floor(ordered.length * share))
	];
}

const [command, ...args] = process.argv.slice(2);
if (command === "record") {
	await record(args[0], args[1], args[2] ?? ".corpora");
} else if (command === "compare") {
	// `--expect typings,source map`: sections whose differences are intended.
	const expectAt = args.indexOf("--expect");
	const expected =
		expectAt === -1
			? []
			: (args[expectAt + 1] ?? "").split(",").filter(Boolean);
	const folders = args.filter(
		(_, index) =>
			expectAt === -1 || (index !== expectAt && index !== expectAt + 1),
	);
	process.exit(compare(folders[0], folders[1], new Set(expected)) ? 0 : 1);
} else if (command === "time") {
	const jsonAt = args.indexOf("--json");
	const jsonFile = jsonAt === -1 ? undefined : args[jsonAt + 1];
	const positional = jsonAt === -1 ? args : args.slice(0, jsonAt);
	await time(
		positional[0],
		Number(positional[1] ?? 5),
		positional[2] ?? ".corpora",
		jsonFile,
	);
} else if (command === "heap") {
	await measureHeap(args[0], args[1]);
} else {
	console.error(
		"usage: record <checkout> <out> [corpora] | compare <a> <b> [--expect <section>,...] | time <checkout> <runs> [corpora] [--json <file>]",
	);
	process.exit(2);
}
