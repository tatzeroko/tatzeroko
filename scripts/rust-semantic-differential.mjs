// Compare supported Rust source-definition queries with TypeScript on pinned
// Apex corpora. This deliberately reports parity categories rather than
// treating the Rust engine's documented unsupported cases as failures.
//
//   node scripts/rust-semantic-differential.mjs [.corpora] [report.json]
//
// Both engines receive the scanned project/package layout and the source
// metadata objects and fields the scan finds.
import { execFileSync } from "node:child_process";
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
import {
	rustMetadataObjects,
	rustWorkspaceLayout,
} from "./rust-semantic-workspace.mjs";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const corpusFolder = path.resolve(process.argv[2] ?? ".corpora");
const reportPath = path.resolve(
	process.argv[3] ?? path.join("artifacts", "rust-semantic-differential.json"),
);
const corpora = [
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
		name: "fflib-apex-common",
		repository: "apex-enterprise-patterns/fflib-apex-common",
		commit: "69ad914b24e1bcbcf5e3f2cb0795c9541895a3a9",
	},
	{
		name: "apex-recipes",
		repository: "trailheadapps/apex-recipes",
		commit: "2b45b379edd38169e599a496a902e516a61d26c9",
	},
];
const MAX_QUERIES_PER_FILE = 64;
const MAX_EXAMPLES_PER_CORPUS = 80;
const MAX_EDIT_SEQUENCES_PER_CORPUS = 40;

function git(root, ...args) {
	return execFileSync(
		"git",
		["-C", root, "-c", "core.hooksPath=/dev/null", ...args],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
	).trim();
}

function ensureCorpus(corpus) {
	const root = path.join(corpusFolder, corpus.name);
	mkdirSync(corpusFolder, { recursive: true });
	let isNewClone = false;
	if (!existsSync(path.join(root, ".git"))) {
		execFileSync(
			"git",
			[
				"clone",
				"-q",
				"--filter=blob:none",
				"--no-checkout",
				`https://github.com/${corpus.repository}.git`,
				root,
			],
			{ stdio: "inherit" },
		);
		isNewClone = true;
	}
	const isEmptyNoCheckout = readdirSync(root).every(
		(entry) => entry === ".git",
	);
	if (
		!isNewClone &&
		!isEmptyNoCheckout &&
		git(root, "status", "--porcelain", "--untracked-files=all") !== ""
	) {
		throw new Error(
			`${corpus.name}: refusing to change a dirty corpus at ${root}`,
		);
	}
	if (
		isNewClone ||
		isEmptyNoCheckout ||
		git(root, "rev-parse", "HEAD") !== corpus.commit
	) {
		git(root, "checkout", "-q", corpus.commit);
	}
	if (git(root, "rev-parse", "HEAD") !== corpus.commit) {
		throw new Error(`${corpus.name}: checkout does not match pinned revision`);
	}
	return root;
}

function sample(values, limit) {
	if (values.length <= limit) {
		return values;
	}
	const stride = Math.ceil(values.length / limit);
	return values.filter((_, index) => index % stride === 0).slice(0, limit);
}

function locationKey(location) {
	return location ? `${location.file}\0${location.offset}` : undefined;
}

function emptyCounts() {
	return {
		queries: 0,
		tsUnique: 0,
		exact: 0,
		tsOnly: 0,
		rustOnly: 0,
		different: 0,
		tsAmbiguous: 0,
		bothUnresolved: 0,
		rootCauses: {
			"platform-or-metadata": 0,
			"nested-type-enum-static": 0,
			"receiver-inference-scope": 0,
			"source-member-inheritance": 0,
		},
		rootCausesByCategory: {
			tsOnly: {
				"platform-or-metadata": 0,
				"nested-type-enum-static": 0,
				"receiver-inference-scope": 0,
				"source-member-inheritance": 0,
			},
			different: {
				"platform-or-metadata": 0,
				"nested-type-enum-static": 0,
				"receiver-inference-scope": 0,
				"source-member-inheritance": 0,
			},
		},
	};
}

function rootCause(receiver, member) {
	const standard =
		/^(database|test|schema|messaging|system|restclient|http|json|math|date|datetime|list|map|set|string|blob|id|limits|userinfo)$/i;
	if (
		standard.test(receiver.split(".").at(-1) ?? receiver) ||
		/(__c|__r|sobjectdescribe|platformcache|cachepartition)/i.test(
			`${receiver}.${member}`,
		)
	) {
		return "platform-or-metadata";
	}
	if (
		/[A-Z]/.test(member) ||
		receiver.includes(".") ||
		(/^(get|set|contains|add|remove|put|size|isEmpty)$/i.test(member) ===
			false &&
			/^[A-Z]/.test(receiver))
	) {
		return "nested-type-enum-static";
	}
	if (/^(this|[a-z])/.test(receiver)) {
		return "receiver-inference-scope";
	}
	return "source-member-inheritance";
}

function classify(counts, typescriptDefinitions, rustDefinition) {
	const rustKey = locationKey(rustDefinition);
	let category;
	counts.queries += 1;
	if (typescriptDefinitions.length === 1) {
		counts.tsUnique += 1;
		if (rustKey === locationKey(typescriptDefinitions[0])) {
			counts.exact += 1;
			category = "exact";
		} else if (!rustKey) {
			counts.tsOnly += 1;
			category = "tsOnly";
		} else {
			counts.different += 1;
			category = "different";
		}
	} else if (typescriptDefinitions.length > 1) {
		counts.tsAmbiguous += 1;
		if (rustKey) {
			counts.different += 1;
			category = "different";
		} else {
			category = "tsAmbiguous";
		}
	} else if (rustKey) {
		counts.rustOnly += 1;
		category = "rustOnly";
	} else {
		counts.bothUnresolved += 1;
		category = "bothUnresolved";
	}
	return category;
}

function recordRootCause(counts, category, receiver, member) {
	if (category !== "tsOnly" && category !== "different") {
		return;
	}
	const cause = rootCause(receiver, member);
	counts.rootCauses[cause] += 1;
	counts.rootCausesByCategory[category][cause] += 1;
}

async function compareCorpus(core, backend, root) {
	const scan = await core.scanWorkspace([root]);
	const typescript = new core.SemanticWorkspace();
	typescript.setModel(scan.model);
	const sourceFiles = [...scan.apexFiles].sort();
	const sourceTexts = new Map();
	for (const file of [...scan.apexFiles, ...scan.sobjectFiles].sort()) {
		const text = readFileSync(file, "utf8");
		sourceTexts.set(file, text);
		typescript.update(file, text);
	}

	const projectRoot = scan.model.projects[0]?.root ?? root;
	const rust = backend.createSemanticWorkspace(
		projectRoot,
		rustWorkspaceLayout(scan.model),
	);
	for (const file of sourceFiles) {
		rust.updateFile(file, sourceTexts.get(file));
	}
	for (const object of rustMetadataObjects(
		scan.sobjectFiles.map((file) => ({ file, text: sourceTexts.get(file) })),
	)) {
		rust.updateMetadataObject(object);
	}

	const counts = emptyCounts();
	const byCorpus = [];
	const examples = [];
	const examplesByCategory = Object.fromEntries(
		["tsOnly", "rustOnly", "different", "tsAmbiguous", "bothUnresolved"].map(
			(category) => [category, []],
		),
	);
	const exactQueries = [];
	for (const file of sourceFiles) {
		const text = sourceTexts.get(file);
		const resolver = typescript.resolver(file, text);
		const tokens = resolver.tokens;
		const memberTokens = sample(
			[...resolver.memberAccesses()],
			MAX_QUERIES_PER_FILE,
		);
		const perFile = emptyCounts();
		for (const token of memberTokens) {
			const offset = tokens.start[token];
			const receiverRange = resolver.receiverOf(token);
			const receiverText =
				receiverRange.start >= 0 && receiverRange.end >= receiverRange.start
					? text.slice(receiverRange.start, receiverRange.end)
					: "";
			const memberText = text.slice(tokens.start[token], tokens.end[token]);
			const tsDefinitions = typescript.definitions(file, text, offset);
			const rustDefinition = rust.definitionAt(file, offset) ?? undefined;
			const category = classify(perFile, tsDefinitions, rustDefinition);
			recordRootCause(perFile, category, receiverText, memberText);
			if (category === "exact") {
				exactQueries.push({
					source: path.relative(root, file),
					offset,
					target: path.relative(root, tsDefinitions[0].file),
					targetOffset: tsDefinitions[0].offset,
				});
			}
			if (category && category !== "exact") {
				const example = {
					category,
					file: path.relative(root, file),
					offset,
					receiver: receiverText,
					member: memberText,
					ts: tsDefinitions.map(
						({ file: targetFile, offset: targetOffset }) => ({
							file: path.relative(root, targetFile),
							offset: targetOffset,
						}),
					),
					rust: rustDefinition
						? {
								file: path.relative(root, rustDefinition.file),
								offset: rustDefinition.offset,
							}
						: undefined,
				};
				if (examples.length < MAX_EXAMPLES_PER_CORPUS) {
					examples.push(example);
				}
				const categoryExamples = examplesByCategory[category];
				if (
					categoryExamples &&
					categoryExamples.length < MAX_EXAMPLES_PER_CORPUS
				) {
					categoryExamples.push(example);
				}
			}
		}
		for (const key of Object.keys(counts)) {
			if (key === "rootCauses") {
				for (const cause of Object.keys(counts.rootCauses)) {
					counts.rootCauses[cause] += perFile.rootCauses[cause];
				}
				continue;
			}
			if (key === "rootCausesByCategory") {
				for (const category of Object.keys(counts.rootCausesByCategory)) {
					for (const cause of Object.keys(
						counts.rootCausesByCategory[category],
					)) {
						counts.rootCausesByCategory[category][cause] +=
							perFile.rootCausesByCategory[category][cause];
					}
				}
				continue;
			}
			counts[key] += perFile[key];
		}
		if (perFile.queries > 0) {
			byCorpus.push({ file: path.relative(root, file), ...perFile });
		}
	}
	const editCounts = emptyCounts();
	const edits = [];
	for (const file of sourceFiles) {
		if (edits.length >= MAX_EDIT_SEQUENCES_PER_CORPUS) {
			break;
		}
		const original = sourceTexts.get(file);
		const resolver = typescript.resolver(file, original);
		const tokens = resolver.tokens;
		for (const token of resolver.memberAccesses()) {
			if (edits.length >= MAX_EDIT_SEQUENCES_PER_CORPUS) {
				break;
			}
			const start = tokens.start[token];
			const end = tokens.end[token];
			const member = original.slice(start, end);
			if (member.length < 4) {
				continue;
			}
			const incompleteMember = member.slice(0, -1);
			const incomplete =
				original.slice(0, start) + incompleteMember + original.slice(end);
			typescript.update(file, incomplete);
			rust.updateFile(file, incomplete);
			const tsDefinitions = typescript.definitions(file, incomplete, start);
			const rustDefinition = rust.definitionAt(file, start) ?? undefined;
			const category = classify(editCounts, tsDefinitions, rustDefinition);
			edits.push({
				file: path.relative(root, file),
				offset: start,
				originalMember: member,
				incompleteMember,
				category,
				ts: tsDefinitions.map(({ file: targetFile, offset }) => ({
					file: path.relative(root, targetFile),
					offset,
				})),
				rust: rustDefinition
					? {
							file: path.relative(root, rustDefinition.file),
							offset: rustDefinition.offset,
						}
					: undefined,
			});
			typescript.update(file, original);
			rust.updateFile(file, original);
			break;
		}
	}
	rust.dispose();
	return {
		revision: git(root, "rev-parse", "HEAD"),
		apexFiles: sourceFiles.length,
		sampledFiles: byCorpus.length,
		counts,
		exactQueries,
		incompleteEditSequences: {
			description:
				"Shorten one member identifier by one UTF-16 code unit, query, then restore the original file.",
			counts: editCounts,
			samples: edits,
		},
		examples,
		examplesByCategory,
		files: byCorpus,
	};
}

const require = createRequire(import.meta.url);
const core = require(path.join(repositoryRoot, "packages/core/dist/index.js"));
const native = require(
	path.join(repositoryRoot, "packages/native/dist/index.js"),
);
const backend = native.loadBackend("native");
const report = {
	formatVersion: 1,
	engineRevision: git(repositoryRoot, "rev-parse", "HEAD"),
	engineWorkingTreeDirty:
		git(repositoryRoot, "status", "--porcelain", "--untracked-files=all") !==
		"",
	node: process.version,
	platform: `${process.platform}-${process.arch}`,
	engineScope:
		"Source member-access definitions only; both engines receive the host-scanned project/package layout and the source-metadata objects and fields parsed from the scanned sobject files.",
	querySampling: `Up to ${MAX_QUERIES_PER_FILE} evenly spaced TypeScript member-access positions per Apex file.`,
	corpora: {},
};

for (const corpus of corpora) {
	const root = ensureCorpus(corpus);
	const result = await compareCorpus(core, backend, root);
	report.corpora[corpus.name] = result;
	console.log(
		`${corpus.name}: ${result.apexFiles} Apex files, ${result.counts.queries} queries, ` +
			`${result.counts.exact} exact / ${result.counts.tsUnique} TypeScript-unique`,
	);
}

mkdirSync(path.dirname(reportPath), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`report: ${reportPath}`);
