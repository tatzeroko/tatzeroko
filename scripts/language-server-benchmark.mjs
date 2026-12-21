// Speed and memory of the language server's workspace service on pinned
// public projects, for each build of the Apex engine.
//
//   node scripts/language-server-benchmark.mjs [--runs 5] [--corpora .corpora] [--reference <checkout>] [corpus...]
//
// Prints a table and writes artifacts/language-server-benchmark.json. Every
// sample is a fresh process, and they run one at a time, the engines in turn,
// so that peak memory is one engine's and a busy moment spreads over all.
// Needs an idle machine, core, native and language-server built, and the
// corpora that `pnpm baseline:compare` or accuracy.mjs cloned.
//
// `--reference` names a built checkout to measure too. One from before the
// Rust engine, up to the tag rust-dual-engine-c15a5e9, runs the TypeScript
// engine, which the budgets in docs/benchmarking.md are relative to.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const CORPORA = ["NPSP", "NebulaLogger", "fflib-apex-common", "apex-recipes"];
const BYTES_PER_MEBIBYTE = 1048576;
const SUSTAINED_EDITS = 40;
const WARM_FILES = 40;
const WARM_POSITIONS_PER_FILE = 6;
const REFERENCE_QUESTIONS = 24;
const MEASURES = {
	initializeMs: "cold init",
	firstEditMs: "first edit",
	firstEditToQueryMs: "first edit→query",
	sustainedEditMs: "sustained edit",
	sustainedEditToQueryMs: "sustained edit→query",
	structuralEditMs: "structural edit",
	structuralEditToQueryMs: "structural edit→query",
	publishMs: "publish after structural",
	definitionMs: "definition p50",
	definitionP95Ms: "definition p95",
	hoverP95Ms: "hover p95",
	completionP95Ms: "completion p95",
	signatureHelpP95Ms: "signature help p95",
	referencesP95Ms: "references p95",
	peakMiB: "peak RSS MiB",
	retainedMiB: "retained RSS MiB",
	engineMiB: "engine MiB",
};

/** The value below which a share of the samples lie. */
const quantile = (samples, share) => {
	const sorted = [...samples].sort((left, right) => left - right);
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];
};
const median = (samples) => quantile(samples, 0.5);

const timed = (action) => {
	const started = performance.now();
	action();
	return performance.now() - started;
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

const insert = (text, offset, added) =>
	text.slice(0, offset) + added + text.slice(offset);

/** One run of one engine on one corpus, in this process. */
async function measure(checkout, engine, corpus) {
	const require = createRequire(import.meta.url);
	const server = require(
		path.join(checkout, "packages/language-server/dist/index.js"),
	);
	let apex;
	if (engine !== "typescript") {
		const { ARTIFACTS } = require(
			path.join(checkout, "packages/native/dist/index.js"),
		);
		apex = server.loadApexBackend(engine, ARTIFACTS);
		if ("failure" in apex || apex.fallbacks.length > 0) {
			throw new Error(`build:rust has not built the ${engine} engine`);
		}
	}
	const service = server.createWorkspaceService({
		roots: [corpus],
		onTypings: () => {},
		...(apex ? { apex } : {}),
	});
	const started = performance.now();
	await service.initialize();
	await service.idle();
	const result = { initializeMs: performance.now() - started };

	const files = execFileSync("git", ["ls-files", "*.cls"], {
		cwd: corpus,
		encoding: "utf8",
		maxBuffer: 1 << 26,
	})
		.split("\n")
		.filter(
			(file) => file !== "" && service.projectRootOf(path.join(corpus, file)),
		)
		.map((file) => path.join(corpus, file));
	const texts = new Map(
		files.map((file) => [file, readFileSync(file, "utf8")]),
	);

	// The largest file with a method: the slowest to edit.
	const [file] = files
		.filter((candidate) => bodyOffset(texts.get(candidate)) >= 0)
		.sort((left, right) => texts.get(right).length - texts.get(left).length);
	let text = texts.get(file);
	let version = 1;
	service.documentChanged(file, text, { version });
	await service.idle();

	const edit = (offset, added) => {
		text = insert(text, offset, added);
		version++;
		service.documentChanged(file, text, {
			version,
			changes: [{ range: [offset, offset], text: added }],
		});
	};
	const at = bodyOffset(text);
	const query = () =>
		service.definitions(
			file,
			text,
			text.indexOf("(", at + SUSTAINED_EDITS) - 1,
		);
	/** An edit, and the time until a question about the new text is answered. */
	const editThenQuery = (offset, added) => {
		const edited = timed(() => edit(offset, added));
		return [edited, edited + timed(query)];
	};

	[result.firstEditMs, result.firstEditToQueryMs] = editThenQuery(at, " ");
	const sustained = Array.from({ length: SUSTAINED_EDITS }, () =>
		editThenQuery(at, " "),
	);
	result.sustainedEditMs = median(sustained.map(([edited]) => edited));
	result.sustainedEditToQueryMs = median(sustained.map(([, total]) => total));
	await service.idle();
	[result.structuralEditMs, result.structuralEditToQueryMs] = editThenQuery(
		text.lastIndexOf("}"),
		"\n\tpublic void addedByBenchmark(Account changed) {}\n",
	);
	const publishing = performance.now();
	await service.idle();
	result.publishMs = performance.now() - publishing;

	await measureQueries(service, spread(files, WARM_FILES), texts, file, result);

	if (service.status().apexEngine?.failure) {
		throw new Error(service.status().apexEngine.failure);
	}
	result.peakMiB = (process.resourceUsage().maxRSS * 1024) / BYTES_PER_MEBIBYTE;
	global.gc();
	global.gc();
	result.retainedMiB = process.memoryUsage().rss / BYTES_PER_MEBIBYTE;
	result.engineMiB = service.status().apexEngine?.memoryMB;
	await service.dispose();
	return result;
}

/** Questions about files nobody is editing, each asked once to warm up. */
async function measureQueries(service, files, texts, edited, result) {
	const places = files
		.filter((file) => file !== edited)
		.flatMap((file) => {
			const text = texts.get(file);
			return [
				["definitions", /\b[A-Za-z_]\w*/g, 0],
				["apexHover", /\b[A-Za-z_]\w*/g, 0],
				["apexCompletion", /\w\.(?=[A-Za-z_])/g, 2],
				["signatureHelp", /\w\(/g, 2],
			].flatMap(([question, pattern, after]) =>
				spread([...text.matchAll(pattern)], WARM_POSITIONS_PER_FILE).map(
					({ index }) => [question, file, text, index + after],
				),
			);
		});
	const samples = {};
	for (const isWarm of [false, true]) {
		for (const [question, ...place] of places) {
			const elapsed = timed(() => service[question](...place));
			if (isWarm) {
				samples[question] ??= [];
				samples[question].push(elapsed);
			}
		}
	}
	result.definitionMs = median(samples.definitions);
	result.definitionP95Ms = quantile(samples.definitions, 0.95);
	result.hoverP95Ms = quantile(samples.apexHover, 0.95);
	result.completionP95Ms = quantile(samples.apexCompletion, 0.95);
	result.signatureHelpP95Ms = quantile(samples.signatureHelp, 0.95);

	const references = [];
	const methods = files.flatMap((file) => {
		const text = texts.get(file);
		const method = /\b\w+(?=\s*\([^()]*\)\s*\{)/.exec(text);
		return method ? [[file, text, method.index]] : [];
	});
	for (const place of spread(methods, REFERENCE_QUESTIONS)) {
		const started = performance.now();
		await service.references(...place);
		references.push(performance.now() - started);
	}
	result.referencesP95Ms = quantile(references, 0.95);
}

/** Every engine on every corpus, `runs` times, each in its own process. */
function runAll({ runs, corporaFolder, reference, corpora }) {
	const engines = [
		...(reference ? [["typescript", path.resolve(reference)]] : []),
		["native", repositoryRoot],
		["wasm", repositoryRoot],
	];
	const report = {
		platform: `${process.platform}-${process.arch}`,
		cpu: os.cpus()[0]?.model,
		node: process.version,
		runs,
		corpora: {},
	};
	for (const corpus of corpora) {
		const samples = Object.fromEntries(engines.map(([name]) => [name, []]));
		for (let run = 0; run < runs; run++) {
			for (const [engine, checkout] of engines) {
				const output = execFileSync(
					process.execPath,
					[
						"--expose-gc",
						fileURLToPath(import.meta.url),
						"--sample",
						checkout,
						engine,
						path.resolve(corporaFolder, corpus),
					],
					{ encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
				);
				samples[engine].push(JSON.parse(output.trim().split("\n").at(-1)));
			}
		}
		report.corpora[corpus] = samples;
		printTable(corpus, samples);
	}
	const output = path.join(
		repositoryRoot,
		"artifacts/language-server-benchmark.json",
	);
	mkdirSync(path.dirname(output), { recursive: true });
	writeFileSync(output, `${JSON.stringify(report, null, "\t")}\n`);
	console.log(`\nWrote ${path.relative(process.cwd(), output)}`);
}

/** Median and highest sample of each measure, a row per measure. */
function printTable(corpus, samples) {
	const engines = Object.keys(samples);
	console.log(`\n### ${corpus}\n`);
	console.log(`| Median (highest) | ${engines.join(" | ")} |`);
	console.log(`| --- |${" ---: |".repeat(engines.length)}`);
	for (const [measure, label] of Object.entries(MEASURES)) {
		const cells = engines.map((engine) => {
			const values = samples[engine]
				.map((sample) => sample[measure])
				.filter((value) => value !== undefined && value !== null);
			if (values.length === 0) {
				return "—";
			}
			const show = (value) => value.toFixed(value < 10 ? 2 : 0);
			return `${show(median(values))} (${show(Math.max(...values))})`;
		});
		console.log(`| ${label} | ${cells.join(" | ")} |`);
	}
}

const { values: options, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		runs: { type: "string", default: "5" },
		corpora: { type: "string", default: path.join(repositoryRoot, ".corpora") },
		reference: { type: "string" },
		sample: { type: "boolean", default: false },
	},
});
if (options.sample) {
	const [checkout, engine, corpus] = positionals;
	console.log(JSON.stringify(await measure(checkout, engine, corpus)));
} else {
	runAll({
		runs: Number(options.runs),
		corporaFolder: options.corpora,
		reference: options.reference,
		corpora: positionals.length > 0 ? positionals : CORPORA,
	});
}
