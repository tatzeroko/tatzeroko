// A generated Salesforce workspace of several projects, larger than any
// public one, for measuring how the engine scales.
//
//   node scripts/synthetic-workspace.mjs <folder> <size> [--seed <n>]
//
// <size> is tiny, small, medium or large (`SIZES`, in Apex classes; NPSP has
// about 1,000 Apex files). <folder> must not exist or must be empty: nothing
// is ever written into a real project. The same size and seed always give
// the same files, byte for byte.
//
// The workspace folder holds these sfdx projects, as `scanWorkspace` reads
// them:
//   core/     namespace `synco`, package SynCore (`core-app`)
//   service/  package SynService (`service-app`), which depends on SynCore
//   sales/    unpackaged, two package directories (`sales-app`, `sales-ext`)
//   legacy/   unpackaged (`src`); its package directory holds the root of
//             another project, legacy/src/plugin (`plugin-app`)
// and in them:
//   - classes of the same simple name in every project (`SynUtil`,
//     `SynConstants`, `SynSelector`), and in both of sales's directories
//     (`SalesHelper`);
//   - interface families with skewed, wide implementer sets, some of them
//     implemented from service through the `synco` namespace;
//   - inheritance chains `CHAIN_DEPTH` classes deep, each level overriding
//     the virtual methods of the one above;
//   - methods called from nearly every class (`SynUtil.log`, `SynUtil.check`);
//   - test classes and triggers;
//   - `UNFINISHED_SHARE` of the service classes cut off inside a parameter
//     list, as while typing.
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Apex classes per size, test classes and triggers included. */
export const SIZES = { tiny: 120, small: 600, medium: 2000, large: 5000 };

/** Classes in each inheritance chain, the base included. */
const CHAIN_DEPTH = 12;
/** One chain per this many classes of a package directory, at least one. */
const CLASSES_PER_CHAIN = 250;
/** One interface family per this many classes, at least one. */
const CLASSES_PER_INTERFACE = 150;
/** One trigger per this many classes. */
const CLASSES_PER_TRIGGER = 200;
const IMPLEMENTER_SHARE = 0.4;
/** Of service's implementers, those that implement a core interface instead. */
const NAMESPACED_IMPLEMENTER_SHARE = 0.3;
const TEST_SHARE = 0.15;
const UNFINISHED_SHARE = 0.03;
const INNER_CLASS_SHARE = 0.1;

/** Package directories, their share of the classes, and their project. */
const UNITS = [
	{ project: "core", path: "core-app", prefix: "Core", share: 0.3 },
	{ project: "service", path: "service-app", prefix: "Svc", share: 0.25 },
	{ project: "sales", path: "sales-app", prefix: "Sales", share: 0.15 },
	{ project: "sales", path: "sales-ext", prefix: "SalesExt", share: 0.07 },
	{ project: "legacy", path: "src", prefix: "Legacy", share: 0.13 },
	{
		project: "legacy/src/plugin",
		path: "plugin-app",
		prefix: "Plugin",
		share: 0.1,
	},
];

const MANIFESTS = {
	core: {
		namespace: "synco",
		packageDirectories: [
			{
				path: "core-app",
				package: "SynCore",
				versionNumber: "1.0.0.NEXT",
				default: true,
			},
		],
	},
	service: {
		packageDirectories: [
			{
				path: "service-app",
				package: "SynService",
				versionNumber: "1.0.0.NEXT",
				default: true,
				dependencies: [{ package: "SynCore", versionNumber: "1.0.0.LATEST" }],
			},
		],
	},
	sales: {
		packageDirectories: [
			{ path: "sales-app", default: true },
			{ path: "sales-ext" },
		],
	},
	legacy: { packageDirectories: [{ path: "src", default: true }] },
	"legacy/src/plugin": {
		packageDirectories: [{ path: "plugin-app", default: true }],
	},
};

/** Names every project declares, so that they repeat across projects. */
const SHARED_CLASSES = ["SynUtil", "SynConstants", "SynSelector"];

/** Deterministic numbers in [0, 1) (mulberry32). */
function random(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Writes a workspace of `size` into `folder` and says what it holds:
 * `classes` and `triggers` written, and names known to be declared.
 */
export function generateWorkspace(folder, size, seed = 1) {
	const classCount = SIZES[size];
	if (classCount === undefined) {
		throw new Error(`unknown size ${size}; one of ${Object.keys(SIZES)}`);
	}
	mkdirSync(folder, { recursive: true });
	if (readdirSync(folder).length > 0) {
		throw new Error(`${folder} is not empty`);
	}

	const next = random(seed);
	const pick = (items) => items[Math.floor(next() * items.length)];
	const files = new Map();
	const write = (relative, text) => files.set(relative, text);

	for (const [project, manifest] of Object.entries(MANIFESTS)) {
		write(
			`${project}/sfdx-project.json`,
			`${JSON.stringify({ ...manifest, sourceApiVersion: "62.0" }, null, 2)}\n`,
		);
	}

	let triggers = 0;
	let classes = 0;
	// Core's interfaces, which service implements through the namespace;
	// core comes first in UNITS.
	let coreInterfaces = [];
	for (const unit of UNITS) {
		const base = `${unit.project}/${unit.path}/main/default`;
		const classFile = (name, text) => {
			write(`${base}/classes/${name}.cls`, text);
			classes++;
		};
		const budget = Math.max(12, Math.round(classCount * unit.share));
		const isCore = unit.project === "core";
		const access = isCore ? "global" : "public";

		const shared =
			unit.project === "sales" && unit.path === "sales-ext"
				? ["SalesHelper"]
				: unit.project === "sales"
					? [...SHARED_CLASSES, "SalesHelper"]
					: SHARED_CLASSES;
		for (const name of shared) {
			classFile(name, sharedClass(name, access));
		}

		const interfaces = Array.from(
			{ length: Math.max(1, Math.round(budget / CLASSES_PER_INTERFACE)) },
			(_, index) => `${unit.prefix}Handler${index + 1}`,
		);
		if (isCore) {
			coreInterfaces = interfaces;
		}
		for (const name of interfaces) {
			classFile(name, interfaceClass(name, access));
		}

		const chainCount = Math.max(1, Math.floor(budget / CLASSES_PER_CHAIN));
		for (let chain = 1; chain <= chainCount; chain++) {
			for (let level = 0; level < CHAIN_DEPTH; level++) {
				const name = `${unit.prefix}Chain${chain}L${level}`;
				classFile(
					name,
					chainClass(name, level, `${unit.prefix}Chain${chain}L${level - 1}`),
				);
			}
		}

		const ordinary = Math.max(
			4,
			budget - shared.length - interfaces.length - chainCount * CHAIN_DEPTH,
		);
		const testCount = Math.round(ordinary * TEST_SHARE);
		const serviceCount = ordinary - testCount;
		const serviceName = (index) =>
			`${unit.prefix}Service${String(index).padStart(4, "0")}`;
		for (let index = 1; index <= serviceCount; index++) {
			// Skewed towards the first interfaces, so a few have many implementers.
			const family =
				next() < IMPLEMENTER_SHARE
					? interfaces[Math.floor(next() ** 2 * interfaces.length)]
					: undefined;
			// Service implements some of core's global interfaces by namespace.
			const implemented =
				family &&
				unit.project === "service" &&
				next() < NAMESPACED_IMPLEMENTER_SHARE
					? `synco.${coreInterfaces[Math.floor(next() ** 2 * coreInterfaces.length)]}`
					: family;
			const callees = Array.from({ length: 1 + Math.floor(next() * 3) }, () =>
				serviceName(1 + Math.floor(next() * serviceCount)),
			);
			let text = serviceClass(serviceName(index), {
				implemented,
				callees,
				methodCount: 4 + Math.floor(next() * 7),
				hasInner: next() < INNER_CLASS_SHARE,
				next,
				pick,
			});
			if (next() < UNFINISHED_SHARE) {
				// Cut inside the parameter list of the first method.
				const cut = text.indexOf("(List<Account> rec");
				text = text.slice(0, cut + "(List<Account> rec".length);
			}
			classFile(serviceName(index), text);
		}
		for (let index = 1; index <= testCount; index++) {
			const name = `${unit.prefix}Service${String(index).padStart(4, "0")}Test`;
			classFile(name, testClass(name, serviceName(index)));
		}

		const triggerCount = Math.floor(budget / CLASSES_PER_TRIGGER);
		for (let index = 1; index <= triggerCount; index++) {
			const name = `${unit.prefix}AccountTrigger${index}`;
			write(
				`${base}/triggers/${name}.trigger`,
				`trigger ${name} on Account (before insert, after update) {\n` +
					`\tSynUtil.log('${name}');\n` +
					`\t${serviceName(1)}.compute(Trigger.new.size());\n}\n`,
			);
			triggers++;
		}
	}

	for (const [relative, text] of [...files].sort()) {
		const file = path.join(folder, relative);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, text);
	}
	return {
		classes,
		triggers,
		files: files.size,
		knownNames: ["SynUtil", "CoreHandler1", "CoreChain1L11"],
	};
}

function sharedClass(name, access) {
	return [
		`${access} with sharing class ${name} {`,
		`\t${access} static final String PREFIX = '${name}';`,
		`\t${access} static void log(String message) {`,
		"\t\tSystem.debug(PREFIX + message);",
		"\t}",
		`\t${access} static Boolean check(Object value) {`,
		"\t\treturn value != null;",
		"\t}",
		`\t${access} static List<Account> accounts(Set<Id> ids) {`,
		"\t\treturn [SELECT Id, Name FROM Account WHERE Id IN :ids];",
		"\t}",
		"}",
		"",
	].join("\n");
}

function interfaceClass(name, access) {
	return [
		`${access} interface ${name} {`,
		"\tvoid handle(SObject record);",
		"\tString describe();",
		"\tInteger weight(Integer base);",
		"}",
		"",
	].join("\n");
}

function chainClass(name, level, parent) {
	const isBase = level === 0;
	const isLast = level === CHAIN_DEPTH - 1;
	const header = isBase
		? `public virtual class ${name} {`
		: `public ${isLast ? "" : "virtual "}class ${name} extends ${parent} {`;
	const modifier = isBase ? "virtual" : "override";
	return [
		header,
		`\tpublic ${modifier} Integer step(Integer value) {`,
		isBase
			? "\t\treturn value + 1;"
			: `\t\treturn super.step(value) + ${level};`,
		"\t}",
		`\tprotected ${modifier} String label() {`,
		`\t\treturn '${name}';`,
		"\t}",
		`\tpublic Integer level${level}() {`,
		"\t\tSynUtil.log(label());",
		`\t\treturn step(${level});`,
		"\t}",
		"}",
		"",
	].join("\n");
}

function serviceClass(
	name,
	{ implemented, callees, methodCount, hasInner, next, pick },
) {
	const lines = [
		`public with sharing class ${name}${implemented ? ` implements ${implemented}` : ""} {`,
		`\tpublic static final String KEY = '${name}';`,
		"\tprivate Integer counter;",
		"\tpublic String status { get; set; }",
		"",
		`\tpublic ${name}() {`,
		"\t\tcounter = 0;",
		"\t}",
		"",
		"\tpublic void process(List<Account> records) {",
		"\t\tfor (Account record : records) {",
		"\t\t\tif (SynUtil.check(record)) {",
		"\t\t\t\tcounter++;",
		"\t\t\t}",
		"\t\t}",
		...callees.map((callee) => `\t\t${callee}.compute(counter);`),
		"\t\tSynUtil.log(KEY);",
		"\t}",
		"",
		"\tpublic static Integer compute(Integer value) {",
		"\t\tSynUtil.log('compute');",
		"\t\treturn value == null ? 0 : value + 1;",
		"\t}",
	];
	for (let method = 1; method <= methodCount; method++) {
		const kind = pick(["String", "Integer", "Boolean"]);
		lines.push(
			"",
			`\tpublic ${kind} step${method}(String input, Integer limitValue) {`,
			"\t\tString result = input;",
			"\t\tfor (Integer index = 0; index < limitValue; index++) {",
			`\t\t\tresult += String.valueOf(index * ${Math.floor(next() * 97)});`,
			"\t\t}",
			"\t\tSynUtil.log(result);",
			kind === "String"
				? "\t\treturn result;"
				: kind === "Integer"
					? "\t\treturn result.length();"
					: "\t\treturn String.isNotBlank(result);",
			"\t}",
		);
	}
	if (implemented) {
		lines.push(
			"",
			"\tpublic void handle(SObject record) {",
			"\t\tSynUtil.check(record);",
			"\t}",
			"\tpublic String describe() {",
			"\t\treturn KEY;",
			"\t}",
			"\tpublic Integer weight(Integer base) {",
			"\t\treturn compute(base);",
			"\t}",
		);
	}
	if (hasInner) {
		lines.push(
			"",
			"\tpublic class Item {",
			"\t\tpublic Integer value;",
			"\t\tpublic Item(Integer value) {",
			"\t\t\tthis.value = value;",
			"\t\t}",
			"\t}",
		);
	}
	lines.push("}", "");
	return lines.join("\n");
}

function testClass(name, subject) {
	return [
		"@IsTest",
		`private class ${name} {`,
		"\t@IsTest",
		"\tstatic void computes() {",
		`\t\tSystem.assertEquals(2, ${subject}.compute(1));`,
		"\t}",
		"\t@IsTest",
		"\tstatic void processes() {",
		`\t\t${subject} subject = new ${subject}();`,
		"\t\tsubject.process(new List<Account>{ new Account(Name = 'A') });",
		"\t\tSystem.assert(subject != null);",
		"\t}",
		"}",
		"",
	].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [folder, size, ...rest] = process.argv.slice(2);
	const seedAt = rest.indexOf("--seed");
	if (!folder || !size) {
		console.error("usage: <folder> <tiny|small|medium|large> [--seed <n>]");
		process.exit(2);
	}
	const seed = seedAt === -1 ? 1 : Number(rest[seedAt + 1]);
	const written = generateWorkspace(path.resolve(folder), size, seed);
	console.log(
		`${written.classes} classes, ${written.triggers} triggers, ${written.files} files`,
	);
}
