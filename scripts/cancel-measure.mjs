// End-to-end cancellation of a long request against the real language server
// over stdio, and what pauses the server's event loop while it runs.
//
//   node scripts/cancel-measure.mjs [options]
//
//   --corpora .corpora     folder of the corpora (NPSP is measured from it)
//   --synthetic <folder>   a workspace from `synthetic-workspace.mjs large`;
//                          generated into a temporary folder when absent
//   --workspaces NPSP,synthetic-large
//   --build native|wasm|both
//   --runs 20              cancelled requests per delay
//   --delays 0,2,5,10,25,50,100   ms from the request to `$/cancelRequest`
//   --method references|incomingCalls
//   --profile              run each server once more under --cpu-prof, with
//                          a 1 ms loop sampler, and attribute every pause
//                          longer than --pause-ms (3) to what ran in it,
//                          and each engine question longer than it
//   --profile-runs 3       requests per delay in the profiled server
//   --sample               run the measured server with the loop sampler and
//                          the question timing on, and list for the slowest
//                          runs of each delay the pauses, engine questions
//                          and collections between cancel and response
//   --out <file>           default artifacts/cancel-measure.json
//
// The server is the built `packages/language-server/dist`, started in a child
// process by this script with `--serve`, which wraps `vscode-languageserver`
// before the server loads it. The child logs, as JSON lines on stderr, when
// stdin hands a request or a cancellation to JavaScript, when the handler's
// token flips, when the handler returns and when a response is written, and
// every garbage collection (`PerformanceObserver` "gc" entries). The client
// times each cancelled request from writing `$/cancelRequest` to reading the
// response. A request's first attempt reads candidate files from disk (from
// the OS cache after the first run); open documents and a retry read from
// memory.
//
// With --profile the pauses are found by a 1 ms interval timer in the server:
// a gap between two of its callbacks longer than --pause-ms is a pause. Each
// pause is mapped onto the CPU profile's samples (same monotonic clock) and
// its time split by what was on the stack: garbage collection, an engine
// call (`ask`, `askDocument`, WebAssembly), the JSON-RPC reader and
// dispatcher, file-read callbacks, or other JavaScript, with its heaviest
// functions named. Profiling slows the server, so pause lengths from that
// pass are upper bounds; latencies come from the pass without it.
import { spawn } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const scriptPath = import.meta.filename;
const now = () => performance.timeOrigin + performance.now();

// ---------------------------------------------------------------------------
// The server side: the real server in this process, with probes.

function serve(checkout, sample) {
	const require = createRequire(import.meta.url);
	const Module = require("node:module");
	const { PerformanceObserver } = require("node:perf_hooks");
	const log = (event) =>
		process.stderr.write(`PROBE ${JSON.stringify(event)}\n`);

	// The CPU profile's clock has another base than performance.now(): a
	// function the profile names, spun at a logged time, ties the two.
	const marked = performance.now();
	(function clockMarker() {
		while (performance.now() - marked < 20) {
			// Spins, so that the profile samples it.
		}
	})();
	log({ ev: "clock", markerMs: marked, origin: performance.timeOrigin });
	new PerformanceObserver((list) => {
		for (const entry of list.getEntries()) {
			log({
				ev: "gc",
				t: performance.timeOrigin + entry.startTime,
				ms: entry.duration,
				kind: entry.detail?.kind,
			});
		}
	}).observe({ entryTypes: ["gc"] });

	if (sample) {
		// A gap between two callbacks of a 1 ms timer is a pause of the loop.
		let last = performance.now();
		setInterval(() => {
			const t = performance.now();
			if (t - last > 2) {
				log({
					ev: "pause",
					start: performance.timeOrigin + last,
					ms: t - last,
				});
			}
			last = t;
		}, 1).unref();
	}

	process.stdin.on("data", (chunk) => {
		const text = chunk.toString("utf8");
		const t = now();
		for (const [, method] of text.matchAll(/"method":"([^"]+)"/g)) {
			log({ ev: "in", t, method });
		}
	});
	const write = process.stdout.write.bind(process.stdout);
	process.stdout.write = (data, ...rest) => {
		const text =
			typeof data === "string" ? data : Buffer.from(data).toString("utf8");
		if (/"id":\d+/.test(text) && /"(result|error)"/.test(text)) {
			log({ ev: "out", t: now() });
		}
		return write(data, ...rest);
	};

	// With the sampler on, time each engine question, in the Node-API addon
	// or the WebAssembly glue, and log the ones longer than 2 ms with what
	// they asked about.
	const timeQuestions = (loaded) => {
		for (const value of Object.values(loaded ?? {})) {
			const prototype = typeof value === "function" ? value.prototype : null;
			for (const name of ["ask", "askDocument"]) {
				const original = prototype?.[name];
				if (typeof original !== "function" || original.__timed) {
					continue;
				}
				const timed = function (question, ...rest) {
					const start = performance.now();
					const answer = original.call(this, question, ...rest);
					const ms = performance.now() - start;
					if (ms > 2) {
						let asked = {};
						try {
							asked = JSON.parse(question);
						} catch {}
						const text = rest.find((part) => typeof part === "string");
						log({
							ev: "ask",
							start: performance.timeOrigin + start,
							ms,
							kind: asked.kind,
							file: asked.file,
							bytes:
								text?.length ?? rest.find((part) => typeof part === "number"),
						});
					}
					return answer;
				};
				timed.__timed = true;
				prototype[name] = timed;
			}
		}
	};

	// Wrap the handlers this script asks, to log the token and the return.
	const load = Module._load;
	Module._load = function (request, ...rest) {
		const loaded = load.call(this, request, ...rest);
		if (
			sample &&
			(request.endsWith(".node") || request.includes("tatzeroko_wasm"))
		) {
			timeQuestions(loaded);
		}
		if (request !== "vscode-languageserver/node" || loaded.__probed) {
			return loaded;
		}
		const probe = (register) => (handler) =>
			register(async (params, token, ...more) => {
				token.onCancellationRequested(() =>
					log({ ev: "tokenCancelled", t: now() }),
				);
				const answer = await handler(params, token, ...more);
				log({ ev: "handlerReturned", t: now() });
				return answer;
			});
		return {
			...loaded,
			__probed: true,
			createConnection(...args) {
				const connection = loaded.createConnection(...args);
				connection.onReferences = probe(
					connection.onReferences.bind(connection),
				);
				// `languages.callHierarchy` is a new object at each reading, so
				// its methods cannot be replaced; it registers through onRequest.
				const onRequest = connection.onRequest.bind(connection);
				connection.onRequest = (type, handler, ...more) =>
					(typeof type === "string" ? type : type?.method) ===
						"callHierarchy/incomingCalls" && typeof handler === "function"
						? probe((wrapped) => onRequest(type, wrapped, ...more))(handler)
						: onRequest(type, handler, ...more);
				return connection;
			},
		};
	};

	// startServer() reads `--stdio` from process.argv.
	process.argv = [process.argv[0], scriptPath, "--stdio"];
	require(
		path.join(checkout, "packages/language-server/dist/index.js"),
	).startServer();
}

// ---------------------------------------------------------------------------
// The client side.

async function main() {
	const { values } = parseArgs({
		options: {
			corpora: {
				type: "string",
				default: path.join(repositoryRoot, ".corpora"),
			},
			synthetic: { type: "string" },
			workspaces: { type: "string", default: "NPSP,synthetic-large" },
			build: { type: "string", default: "both" },
			runs: { type: "string", default: "20" },
			delays: { type: "string", default: "0,2,5,10,25,50,100" },
			method: { type: "string", default: "references" },
			profile: { type: "boolean", default: false },
			"pause-ms": { type: "string", default: "3" },
			"profile-runs": { type: "string", default: "3" },
			sample: { type: "boolean", default: false },
			out: {
				type: "string",
				default: path.join(repositoryRoot, "artifacts/cancel-measure.json"),
			},
		},
	});
	const builds = values.build === "both" ? ["native", "wasm"] : [values.build];
	const runs = Number(values.runs);
	const delays = values.delays.split(",").map(Number);
	const pauseMs = Number(values["pause-ms"]);
	let temporary;
	const workspaces = values.workspaces.split(",").map((name) => {
		if (name === "synthetic-large") {
			let folder = values.synthetic;
			if (!folder) {
				temporary = mkdtempSync(path.join(tmpdir(), "tatzeroko-cancel-"));
				folder = path.join(temporary, "large");
				const child = spawn(
					process.execPath,
					[
						path.join(repositoryRoot, "scripts/synthetic-workspace.mjs"),
						folder,
						"large",
					],
					{ stdio: "inherit" },
				);
				return { name, folder, ready: exited(child), target: SYNTHETIC_TARGET };
			}
			return { name, folder, target: SYNTHETIC_TARGET };
		}
		const target = TARGETS[name];
		if (!target) {
			throw new Error(`${name}: no target request is defined`);
		}
		return { name, folder: path.join(values.corpora, name), target };
	});

	const report = {
		node: process.version,
		method: values.method,
		runs,
		delays,
		results: [],
	};
	try {
		for (const workspace of workspaces) {
			await workspace.ready;
			for (const build of builds) {
				const label = `${workspace.name} ${build}`;
				process.stderr.write(`${label}: measuring\n`);
				const measured = await session(workspace, build, {
					method: values.method,
					runs,
					delays,
					sample: values.sample,
				});
				let pauses;
				if (values.profile) {
					process.stderr.write(`${label}: profiling\n`);
					pauses = await profiled(workspace, build, {
						method: values.method,
						delays,
						pauseMs,
						profileRuns: Number(values["profile-runs"]),
					});
				}
				report.results.push({
					workspace: workspace.name,
					build,
					...measured,
					pauses,
				});
			}
		}
	} finally {
		if (temporary) {
			rmSync(temporary, { recursive: true, force: true });
		}
	}
	mkdirSync(path.dirname(values.out), { recursive: true });
	writeFileSync(values.out, `${JSON.stringify(report, null, 1)}\n`);
	console.log(summary(report));
}

/** The requests asked: a method with many uses in each workspace. */
const SYNTHETIC_TARGET = {
	file: "core/core-app/main/default/classes/SynUtil.cls",
	line: "static void log(",
	name: "log",
};
const TARGETS = {
	NPSP: {
		file: "force-app/infrastructure/apex-mocks/test/classes/fflib_MyList.cls",
		line: "public void add(String value)",
		name: "add",
	},
};

const exited = (child) =>
	new Promise((resolve, reject) =>
		child.on("exit", (code) =>
			code === 0 ? resolve() : reject(new Error(`exit ${code}`)),
		),
	);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A server process and a JSON-RPC client over its stdio. */
function startServer({ profileDir, sample } = {}) {
	const args = [
		...(profileDir
			? [
					"--cpu-prof",
					"--cpu-prof-dir",
					profileDir,
					"--cpu-prof-interval",
					"100",
				]
			: []),
		scriptPath,
		"--serve",
		repositoryRoot,
		...(sample ? ["--sample"] : []),
	];
	const child = spawn(process.execPath, args, {
		stdio: ["pipe", "pipe", "pipe"],
	});
	const probes = [];
	let errors = "";
	let stderr = "";
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
		const lines = stderr.split("\n");
		stderr = lines.pop() ?? "";
		for (const line of lines) {
			if (line.startsWith("PROBE ")) {
				probes.push(JSON.parse(line.slice(6)));
			} else {
				errors += `${line}\n`;
			}
		}
	});
	const waiting = new Map();
	const listeners = [];
	let buffer = Buffer.alloc(0);
	child.stdout.on("data", (chunk) => {
		buffer = Buffer.concat([buffer, chunk]);
		for (;;) {
			const header = buffer.indexOf("\r\n\r\n");
			if (header < 0) {
				return;
			}
			const length = Number(
				/Content-Length: (\d+)/.exec(buffer.subarray(0, header).toString())[1],
			);
			if (buffer.length < header + 4 + length) {
				return;
			}
			const message = JSON.parse(
				buffer.subarray(header + 4, header + 4 + length).toString(),
			);
			buffer = buffer.subarray(header + 4 + length);
			const t = now();
			if (
				message.id !== undefined &&
				!message.method &&
				waiting.has(message.id)
			) {
				waiting.get(message.id)({ message, t });
				waiting.delete(message.id);
			} else if (message.method && message.id !== undefined) {
				// Registrations and configuration requests from the server.
				send({ jsonrpc: "2.0", id: message.id, result: null });
			} else if (message.method) {
				for (const listener of [...listeners]) {
					listener(message);
				}
			}
		}
	});
	function send(message) {
		const body = Buffer.from(JSON.stringify(message));
		child.stdin.write(
			Buffer.concat([
				Buffer.from(`Content-Length: ${body.length}\r\n\r\n`),
				body,
			]),
		);
		return now();
	}
	let nextId = 1;
	return {
		child,
		probes,
		errors: () => errors,
		listeners,
		request(method, params) {
			const id = nextId++;
			const answered = new Promise((resolve) => waiting.set(id, resolve));
			const sentAt = send({ jsonrpc: "2.0", id, method, params });
			return { id, sentAt, answered };
		},
		notify: (method, params) => send({ jsonrpc: "2.0", method, params }),
	};
}

/** Starts a server on a workspace, waits for indexing, opens the target. */
async function open(workspace, build, options) {
	const server = startServer(options);
	const rootUri = pathToFileURL(workspace.folder).href;
	const started = now();
	await server.request("initialize", {
		processId: process.pid,
		rootUri,
		workspaceFolders: [{ uri: rootUri, name: workspace.name }],
		capabilities: {
			textDocument: { callHierarchy: { dynamicRegistration: false } },
		},
		initializationOptions: {
			apexBackend: build,
			nativeArtifacts: path.join(repositoryRoot, "packages/native/artifacts"),
			workspaceRoot: workspace.folder,
		},
	}).answered;
	const indexed = new Promise((resolve) => {
		let sawIndexing = false;
		server.listeners.push((message) => {
			if (message.method !== "tatzeroko/state") {
				return;
			}
			if (message.params.indexing) {
				sawIndexing = true;
			} else if (sawIndexing) {
				resolve();
			}
		});
	});
	server.notify("initialized", {});
	await indexed;
	const indexMs = now() - started;
	// Deferred work (metadata, typings) settles first.
	await sleep(3000);

	const file = path.join(workspace.folder, workspace.target.file);
	const text = readFileSync(file, "utf8");
	const uri = pathToFileURL(file).href;
	server.notify("textDocument/didOpen", {
		textDocument: { uri, languageId: "apex", version: 1, text },
	});
	await sleep(500);
	const lines = text.split("\n");
	const line = lines.findIndex((each) => each.includes(workspace.target.line));
	if (line < 0) {
		throw new Error(`${workspace.name}: no "${workspace.target.line}"`);
	}
	const position = {
		line,
		character: lines[line].indexOf(`${workspace.target.name}(`),
	};
	return { server, uri, position, indexMs };
}

/** The request asked, and how many results its answer has. */
async function requestOf(server, method, uri, position) {
	if (method === "references") {
		return {
			method: "textDocument/references",
			params: {
				textDocument: { uri },
				position,
				context: { includeDeclaration: false },
			},
			count: (result) => result?.length ?? null,
		};
	}
	const { message } = await server.request(
		"textDocument/prepareCallHierarchy",
		{
			textDocument: { uri },
			position,
		},
	).answered;
	const [item] = message.result ?? [];
	if (!item) {
		throw new Error("prepareCallHierarchy gave no item");
	}
	return {
		method: "callHierarchy/incomingCalls",
		params: { item },
		count: (result) => result?.length ?? null,
	};
}

async function stop(server) {
	await server.request("shutdown", null).answered;
	server.notify("exit", null);
	await new Promise((resolve) => server.child.on("exit", resolve));
}

/** Uncancelled requests, then cancelled ones at each delay. */
async function session(workspace, build, { method, runs, delays, sample }) {
	const { server, uri, position, indexMs } = await open(workspace, build, {
		sample,
	});
	const asked = await requestOf(server, method, uri, position);
	const uncancelled = [];
	for (let run = 0; run < 5; run++) {
		const { sentAt, answered } = server.request(asked.method, asked.params);
		const { message, t } = await answered;
		uncancelled.push({ ms: t - sentAt, results: asked.count(message.result) });
		await sleep(100);
	}
	const byDelay = {};
	for (const delay of delays) {
		const samples = [];
		for (let run = 0; run < runs; run++) {
			const from = server.probes.length;
			const { id, sentAt, answered } = server.request(
				asked.method,
				asked.params,
			);
			if (delay > 0) {
				await sleep(delay);
			}
			const cancelAt = server.notify("$/cancelRequest", { id });
			const { message, t } = await answered;
			await sleep(30);
			const mine = server.probes.slice(from);
			const seen = mine.find(
				(probe) => probe.ev === "in" && probe.method === "$/cancelRequest",
			);
			const flipped = mine.find((probe) => probe.ev === "tokenCancelled");
			const collections = mine.filter(
				(probe) =>
					probe.ev === "gc" && probe.t + probe.ms > cancelAt && probe.t < t,
			);
			const between = (probe, start, end) =>
				probe.start < end && probe.start + probe.ms > start;
			samples.push({
				...(sample
					? {
							during: {
								pauses: mine
									.filter(
										(probe) =>
											probe.ev === "pause" && between(probe, cancelAt - 1, t),
									)
									.map(({ start, ms }) => ({
										fromCancel: round(start - cancelAt),
										ms: round(ms),
									})),
								questions: mine
									.filter(
										(probe) =>
											probe.ev === "ask" && between(probe, cancelAt - 5, t),
									)
									.map(({ start, ms, kind, file, bytes }) => ({
										fromCancel: round(start - cancelAt),
										ms: round(ms),
										kind,
										file: file && path.basename(file),
										bytes,
									})),
								collections: collections.map(({ t: at, ms, kind }) => ({
									fromCancel: round(at - cancelAt),
									ms: round(ms),
									kind,
								})),
							},
						}
					: {}),
				cancelAfterMs: cancelAt - sentAt,
				seenMs: seen ? seen.t - cancelAt : null,
				tokenMs: flipped ? flipped.t - cancelAt : null,
				responseMs: t - cancelAt,
				cancelled: message.error?.code === -32800,
				collectionMs: collections.reduce((sum, { ms }) => sum + ms, 0),
			});
			await sleep(50);
		}
		byDelay[delay] = {
			cancelled: samples.filter(({ cancelled }) => cancelled).length,
			answered: samples.filter(({ cancelled }) => !cancelled).length,
			responseMs: stats(samples.map(({ responseMs }) => responseMs)),
			seenMs: stats(
				samples.flatMap(({ seenMs }) => (seenMs === null ? [] : [seenMs])),
			),
			tokenMs: stats(
				samples.flatMap(({ tokenMs }) => (tokenMs === null ? [] : [tokenMs])),
			),
			withCollection: samples.filter(({ collectionMs }) => collectionMs > 0)
				.length,
			collectionMs: stats(samples.map(({ collectionMs }) => collectionMs)),
			...(sample
				? {
						slowest: [...samples]
							.sort((a, b) => b.responseMs - a.responseMs)
							.slice(0, 3)
							.map(({ responseMs, seenMs, tokenMs, during }) => ({
								responseMs: round(responseMs),
								seenMs: seenMs === null ? null : round(seenMs),
								tokenMs: tokenMs === null ? null : round(tokenMs),
								...during,
							})),
					}
				: {}),
		};
	}
	await stop(server);
	return {
		indexMs: round(indexMs),
		results: uncancelled[0]?.results,
		uncancelledMs: stats(uncancelled.map(({ ms }) => ms)),
		byDelay,
	};
}

/**
 * The same requests once under --cpu-prof with the loop sampler on, and each
 * pause attributed to what the profile saw in it.
 */
async function profiled(
	workspace,
	build,
	{ method, delays, pauseMs, profileRuns },
) {
	const profileDir = mkdtempSync(path.join(tmpdir(), "tatzeroko-cancel-prof-"));
	try {
		const { server, uri, position } = await open(workspace, build, {
			profileDir,
			sample: true,
		});
		const asked = await requestOf(server, method, uri, position);
		const windows = [];
		for (let run = 0; run < 3; run++) {
			const { sentAt, answered } = server.request(asked.method, asked.params);
			const { t } = await answered;
			windows.push({ kind: "uncancelled", start: sentAt, end: t });
			await sleep(100);
		}
		for (const delay of delays) {
			for (let run = 0; run < profileRuns; run++) {
				const { id, sentAt, answered } = server.request(
					asked.method,
					asked.params,
				);
				if (delay > 0) {
					await sleep(delay);
				}
				const cancelAt = server.notify("$/cancelRequest", { id });
				const { t } = await answered;
				windows.push({
					kind: `cancel ${delay}`,
					start: sentAt,
					cancelAt,
					end: t,
				});
				await sleep(50);
			}
		}
		await stop(server);
		const [file] = readdirSync(profileDir).filter((name) =>
			name.endsWith(".cpuprofile"),
		);
		if (!file) {
			throw new Error(`no profile: ${server.errors()}`);
		}
		const profile = JSON.parse(
			readFileSync(path.join(profileDir, file), "utf8"),
		);
		return attribute(profile, server.probes, windows, pauseMs);
	} finally {
		rmSync(profileDir, { recursive: true, force: true });
	}
}

const CATEGORIES = [
	["gc", (frame) => frame.functionName === "(garbage collector)"],
	[
		"engine",
		(frame) =>
			["ask", "askDocument"].includes(frame.functionName) ||
			frame.url.startsWith("wasm://") ||
			frame.functionName.startsWith("wasm-function") ||
			frame.functionName.startsWith("$"),
	],
	[
		"jsonrpc",
		(frame) =>
			/vscode-jsonrpc|vscode-languageserver/.test(frame.url) ||
			/^(onData|tryReadHeaders|handleMessage|processMessageQueue|handleRequest|handleNotification|handleResponse|triggerMessageQueue|readMessage)$/.test(
				frame.functionName,
			),
	],
	[
		"fileRead",
		(frame) =>
			/^(readFileAfterRead|readFileAfterClose|readFileHandle|readFile|ReadFileContext)$/.test(
				frame.functionName,
			) ||
			frame.url.endsWith("fs/promises") ||
			frame.url === "node:fs",
	],
];

/** Splits each pause's time by what the profile's samples show in it. */
function attribute(profile, probes, windows, pauseMs) {
	const clock = probes.find((probe) => probe.ev === "clock");
	const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
	const parents = new Map();
	for (const node of profile.nodes) {
		for (const child of node.children ?? []) {
			parents.set(child, node.id);
		}
	}
	const categoryOf = new Map();
	const category = (id) => {
		if (categoryOf.has(id)) {
			return categoryOf.get(id);
		}
		let found = "other";
		const self = nodes.get(id).callFrame;
		if (self.functionName === "(program)" || self.functionName === "(idle)") {
			found = self.functionName === "(idle)" ? "idle" : "program";
		} else {
			// The innermost matching frame decides, so an engine call made from
			// a JSON-RPC handler counts as the engine.
			for (let at = id; at !== undefined; at = parents.get(at)) {
				const frame = nodes.get(at).callFrame;
				const match = CATEGORIES.find(([, test]) => test(frame));
				if (match) {
					found = match[0];
					break;
				}
			}
		}
		categoryOf.set(id, found);
		return found;
	};
	// Each sample's time span, in profile microseconds.
	const times = [];
	let t = profile.startTime;
	for (let index = 0; index < profile.samples.length; index++) {
		t += profile.timeDeltas[index];
		times.push(t);
	}
	// The first sample in clockMarker is when it started, to one interval.
	const markerIds = new Set(
		profile.nodes
			.filter((node) => node.callFrame.functionName === "clockMarker")
			.map((node) => node.id),
	);
	const markerAt = profile.samples.findIndex((id) => markerIds.has(id));
	if (markerAt < 0) {
		throw new Error("the profile has no clockMarker sample");
	}
	// Epoch milliseconds to profile microseconds.
	const toProfile = (t) =>
		times[markerAt] -
		profile.timeDeltas[markerAt] +
		(t - clock.origin - clock.markerMs) * 1000;
	// From the first request to the last answer: indexing and shutdown are
	// not what a cancellation waits behind.
	const firstRequest = Math.min(...windows.map(({ start }) => start));
	const lastAnswer = Math.max(...windows.map(({ end }) => end));
	const pauses = probes.filter(
		(probe) =>
			probe.ev === "pause" &&
			probe.ms > pauseMs &&
			probe.start + probe.ms >= firstRequest &&
			probe.start <= lastAnswer,
	);
	const collections = probes.filter((probe) => probe.ev === "gc");
	const incoming = probes.filter((probe) => probe.ev === "in");
	const questions = probes.filter((probe) => probe.ev === "ask");
	const attributed = pauses.map((pause) => {
		const from = toProfile(pause.start);
		const to = from + pause.ms * 1000;
		const split = {};
		const functions = new Map();
		for (let index = 0; index < times.length; index++) {
			const end = times[index];
			const start = end - profile.timeDeltas[index];
			const overlap = Math.min(end, to) - Math.max(start, from);
			if (overlap <= 0) {
				continue;
			}
			const id = profile.samples[index];
			const kind = category(id);
			split[kind] = (split[kind] ?? 0) + overlap / 1000;
			const frame = nodes.get(id).callFrame;
			const name = `${frame.functionName || "(anonymous)"} ${path.basename(frame.url)}:${frame.lineNumber}`;
			functions.set(name, (functions.get(name) ?? 0) + overlap / 1000);
		}
		const end = pause.start + pause.ms;
		const window = windows.find(
			(each) => each.start <= end && pause.start <= each.end,
		);
		return {
			ms: round(pause.ms),
			during: window?.kind ?? "between requests",
			afterCancel:
				window?.cancelAt !== undefined &&
				pause.start + pause.ms > window.cancelAt,
			split: Object.fromEntries(
				Object.entries(split)
					.sort(([, a], [, b]) => b - a)
					.map(([kind, ms]) => [kind, round(ms)]),
			),
			top: [...functions]
				.sort(([, a], [, b]) => b - a)
				.slice(0, 4)
				.map(([name, ms]) => `${name} ${round(ms)}`),
			gcMs: round(
				collections
					.filter((gc) => gc.t < end && gc.t + gc.ms > pause.start)
					.reduce((sum, { ms }) => sum + ms, 0),
			),
			messages: incoming
				.filter((message) => message.t >= pause.start - 1 && message.t <= end)
				.map(({ method }) => method),
			questions: questions
				.filter(
					(asked) => asked.start < end && asked.start + asked.ms > pause.start,
				)
				.map(({ kind, file, ms, bytes }) => ({
					kind,
					file: file && path.basename(file),
					ms: round(ms),
					bytes,
				})),
		};
	});
	const byCause = {};
	for (const pause of attributed) {
		const [cause] = Object.keys(pause.split).filter((kind) => kind !== "idle");
		byCause[cause ?? "unsampled"] ??= [];
		byCause[cause ?? "unsampled"].push(pause.ms);
	}
	return {
		label: `pauses of the server's loop longer than ${pauseMs} ms under --cpu-prof, by the category with the most time in each`,
		byCause: Object.fromEntries(
			Object.entries(byCause).map(([cause, ms]) => [cause, stats(ms)]),
		),
		longest: [...attributed].sort((a, b) => b.ms - a.ms).slice(0, 12),
		longestQuestions: questions
			.filter((asked) =>
				windows.some(
					({ start, end }) => asked.start >= start && asked.start <= end,
				),
			)
			.sort((a, b) => b.ms - a.ms)
			.slice(0, 10)
			.map(({ kind, file, ms, bytes }) => ({
				kind,
				file: file && path.basename(file),
				ms: round(ms),
				bytes,
			})),
	};
}

function summary(report) {
	const lines = [
		`Cancellation of ${report.method}, ${report.runs} runs per delay; ms from writing $/cancelRequest`,
		"",
		"| Workspace | Build | results | uncancelled p50 | delay | cancelled | seen p95 | token p95 | response p50 | response p95 | max | with GC |",
		"|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
	];
	for (const result of report.results) {
		for (const [delay, row] of Object.entries(result.byDelay)) {
			lines.push(
				`| ${result.workspace} | ${result.build} | ${result.results} | ${result.uncancelledMs.p50} | ${delay} | ${row.cancelled}/${row.cancelled + row.answered} | ${row.seenMs.p95 ?? row.seenMs.max ?? ""} | ${row.tokenMs.p95 ?? row.tokenMs.max ?? ""} | ${row.responseMs.p50} | ${row.responseMs.p95 ?? ""} | ${row.responseMs.max} | ${row.withCollection} |`,
			);
		}
	}
	for (const result of report.results) {
		for (const [delay, row] of Object.entries(result.byDelay)) {
			for (const slow of row.slowest ?? []) {
				lines.push(
					`  slow ${result.workspace} ${result.build} delay ${delay}: ${JSON.stringify(slow)}`,
				);
			}
		}
	}
	for (const result of report.results.filter(({ pauses }) => pauses)) {
		lines.push(
			"",
			`Pauses, ${result.workspace} ${result.build}: ${JSON.stringify(result.pauses.byCause)}`,
		);
		for (const pause of result.pauses.longest.slice(0, 5)) {
			lines.push(
				`  ${pause.ms} ms ${pause.during}: ${JSON.stringify(pause.split)} gc ${pause.gcMs}; ${pause.top.join("; ")}; questions ${JSON.stringify(pause.questions)}`,
			);
		}
		lines.push(
			`  longest questions: ${JSON.stringify(result.pauses.longestQuestions)}`,
		);
	}
	return lines.join("\n");
}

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
		...(ordered.length >= 20 ? { p95: round(rank(0.95)) } : {}),
		max: round(ordered[ordered.length - 1]),
	};
}

const round = (value) => Number(value.toFixed(2));

// Last, so that every constant above is initialised.
if (process.argv[2] === "--serve") {
	serve(process.argv[3], process.argv[4] === "--sample");
} else {
	await main();
}
