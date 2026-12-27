// Packs the publishable packages, installs them the way users do, outside the
// workspace, and checks that the installed server, with the Apex engine it
// carries, generates declarations and
// that the org sync process starts.
//
//   node scripts/smoke-packages.mjs                      pack the workspace's packages
//   node scripts/smoke-packages.mjs --tarballs <folder>  test tarballs packed earlier
//   ... --node <executable>                              run the packages with that Node
//
// With --tarballs the script needs neither pnpm nor a build, so it can test the
// very files a release publishes. With --node the installed server and plugin
// run on another Node, such as the oldest the server supports, while this
// script itself keeps the Node it was started with.
import { execFileSync, execSync, spawn, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const PACKAGES = ["language-server", "typescript-plugin"];

const repo = path.resolve(import.meta.dirname, "..");
const { values } = parseArgs({
	options: { tarballs: { type: "string" }, node: { type: "string" } },
});
const node = values.node ?? process.execPath;
const dir = mkdtempSync(path.join(tmpdir(), "tz smoke "));
if (values.tarballs === undefined) {
	for (const name of PACKAGES)
		execSync(`pnpm pack --pack-destination "${dir}"`, {
			cwd: path.join(repo, "packages", name),
			stdio: "ignore",
		});
} else {
	const source = path.resolve(values.tarballs);
	const given = readdirSync(source).filter((f) => f.endsWith(".tgz"));
	for (const name of PACKAGES) {
		const matching = given.filter((f) => f.startsWith(`tatzeroko-${name}-`));
		if (matching.length !== 1)
			throw new Error(
				`Expected one tarball of @tatzeroko/${name} in ${source}, found ${matching.length}`,
			);
		copyFileSync(path.join(source, matching[0]), path.join(dir, matching[0]));
	}
}
writeFileSync(path.join(dir, "package.json"), '{"private":true}');
const archives = readdirSync(dir).filter((f) => f.endsWith(".tgz"));
execSync(
	`npm install --no-audit --no-fund ${archives.map((f) => `"./${f}"`).join(" ")}`,
	{ cwd: dir, stdio: "inherit" },
);
console.log(
	execFileSync(
		node,
		[
			path.join(repo, "scripts/check-native.mjs"),
			path.join(dir, "node_modules"),
		],
		{ encoding: "utf8" },
	),
);

const work = path.join(dir, "sf project");
mkdirSync(path.join(work, "app/classes"), { recursive: true });
writeFileSync(
	path.join(work, "sfdx-project.json"),
	'{"packageDirectories":[{"path":"app"}]}',
);
writeFileSync(
	path.join(work, "app/classes/Ctl.cls"),
	"public with sharing class Ctl implements Foo { @AuraEnabled public static string go(Id x) { return null; } }",
);
const installed = path.join(dir, "node_modules/@tatzeroko");
execFileSync(node, [
	"-e",
	`require(${JSON.stringify(path.join(installed, "typescript-plugin"))})`,
]);

// The package carries the notices of the Rust code in its WebAssembly build.
for (const file of [
	"ThirdPartyNotices.txt",
	"ThirdPartyNotices-rust-std.html",
]) {
	if (!existsSync(path.join(installed, "language-server/artifacts/wasm", file)))
		throw new Error(`the package lacks artifacts/wasm/${file}`);
}

// The org sync process loads, and without arguments only prints its usage.
const sync = spawnSync(node, [
	path.join(installed, "language-server/bin/org-sync.js"),
]);
if (
	sync.status !== 2 ||
	!String(sync.stderr).includes("usage: tatzeroko-org-sync")
) {
	throw new Error(
		`org-sync: exit ${sync.status}, ${String(sync.stderr).slice(0, 500)}`,
	);
}

const server = spawn(node, [
	path.join(installed, "language-server/bin/server.js"),
	"--stdio",
]);
server.stderr.pipe(process.stderr);
const send = (m) => {
	const s = JSON.stringify({ jsonrpc: "2.0", ...m });
	server.stdin.write(`Content-Length: ${Buffer.byteLength(s)}\r\n\r\n${s}`);
};
send({
	id: 1,
	method: "initialize",
	params: {
		processId: process.pid,
		capabilities: {},
		rootUri: null,
		workspaceFolders: [{ uri: pathToFileURL(work).href, name: "w" }],
	},
});
send({ method: "initialized", params: {} });
let received = "";
server.stdout.on("data", (chunk) => {
	received += chunk;
});
const expected = "go: { (params: { x?: string | null }): Promise<string>";
for (let i = 0; i < 100 && !received.includes(expected); i++)
	await new Promise((r) => setTimeout(r, 100));
server.kill();
if (!received.includes(expected))
	throw new Error(
		`Unexpected output on ${process.platform}-${process.arch}: ${received}`,
	);
const entries = readdirSync(work).sort().join();
if (entries !== "app,sfdx-project.json")
	throw new Error(`The server wrote to the project: ${entries}`);
const version = execFileSync(node, ["--version"], { encoding: "utf8" }).trim();
console.log(`ok on ${process.platform}-${process.arch}, Node ${version}`);
