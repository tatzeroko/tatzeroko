// Checks that Open VSX serves the published extension version for every
// packaged target. Each platform is a separate immutable version record.
//
//   node scripts/check-open-vsx.mjs <vsix folder> <version> [attempts]
//
// A zero exit from `ovsx publish --skip-duplicate` is not enough to establish
// that all target uploads are visible, or that a skipped one holds the same
// file, so this reads back each target and compares the SHA-256 the registry
// reports with the folder's SHA256SUMS.
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const RETRY_SECONDS = 30;
const DEFAULT_ATTEMPTS = 20;
const REGISTRY = "https://open-vsx.org";

export const targetFromVsix = (name) =>
	/^tatzeroko-vscode-(.+)\.vsix$/.exec(name)?.[1];

/** The SHA-256 of each target's VSIX, from a release's SHA256SUMS. */
export const parseSha256Sums = (text) =>
	Object.fromEntries(
		text
			.split("\n")
			.map((line) => line.split(/\s+/))
			.map(([sha256, name]) => [targetFromVsix(name ?? ""), sha256])
			.filter(([target]) => target !== undefined),
	);

/** A published file that differs from the release's. No retry can change it. */
class DifferentFileError extends Error {}

export async function findMissingTargets({
	extensionId,
	version,
	expectedTargets,
	sha256ByTarget,
	fetchImpl = fetch,
}) {
	const [namespace, name] = extensionId.split(".");
	if (!namespace || !name || extensionId.split(".").length !== 2) {
		throw new Error(`invalid extension id: ${extensionId}`);
	}

	const checks = await Promise.all(
		expectedTargets.map(async (target) => {
			const url = `${REGISTRY}/api/${namespace}/${name}/${target}/${version}`;
			const response = await fetchImpl(url);
			if (response.status === 404) {
				return target;
			}
			if (!response.ok) {
				throw new Error(`${target}: Open VSX returned HTTP ${response.status}`);
			}
			const metadata = await response.json();
			if (metadata.version !== version || metadata.targetPlatform !== target) {
				throw new Error(
					`${target}: Open VSX returned mismatched version metadata`,
				);
			}
			const hash = await fetchImpl(metadata.files?.sha256);
			if (!hash.ok) {
				throw new Error(`${target}: Open VSX returned HTTP ${hash.status}`);
			}
			const published = (await hash.text()).trim().split(/\s+/)[0];
			if (published !== sha256ByTarget[target]) {
				throw new DifferentFileError(
					`${target}: Open VSX holds ${published}, the release ${sha256ByTarget[target]}`,
				);
			}
			return undefined;
		}),
	);
	return checks.filter((target) => target !== undefined);
}

export async function verifyOpenVsx({
	extensionId,
	version,
	expectedTargets,
	sha256ByTarget,
	attempts = DEFAULT_ATTEMPTS,
	delayMs = RETRY_SECONDS * 1000,
	fetchImpl = fetch,
	sleepImpl = sleep,
	log = console.log,
}) {
	let missing = expectedTargets;
	let lastError;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			missing = await findMissingTargets({
				extensionId,
				version,
				expectedTargets,
				sha256ByTarget,
				fetchImpl,
			});
			lastError = undefined;
			if (missing.length === 0) {
				log(`${extensionId} ${version}: ${expectedTargets.join(", ")}`);
				return;
			}
			log(`attempt ${attempt}: ${version} lacks ${missing.join(", ")}`);
		} catch (error) {
			if (error instanceof DifferentFileError) {
				throw error;
			}
			lastError = error;
			log(`attempt ${attempt}: cannot read Open VSX: ${error.message}`);
		}
		if (attempt < attempts) {
			await sleepImpl(delayMs);
		}
	}
	if (lastError) {
		throw new Error(
			`could not verify Open VSX publication: ${lastError.message}`,
		);
	}
	throw new Error(
		`Open VSX does not list ${extensionId} ${version} for ${missing.join(", ")}`,
	);
}

const [folder, version, attemptsArg] = process.argv.slice(2);
if (
	process.argv[1] &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	if (!folder || !/^\d+\.\d+\.\d+$/.test(version ?? "")) {
		console.error(
			"usage: check-open-vsx.mjs <vsix folder> <version> [attempts]",
		);
		process.exit(2);
	}
	const attempts = Number(attemptsArg ?? DEFAULT_ATTEMPTS);
	const expectedTargets = readdirSync(folder)
		.map(targetFromVsix)
		.filter((target) => target !== undefined)
		.sort();
	if (!expectedTargets.includes("universal") || expectedTargets.length !== 9) {
		console.error(
			`${folder} must hold eight platform VSIXs and one universal VSIX`,
		);
		process.exit(2);
	}
	const packageJson = JSON.parse(
		readFileSync(
			path.resolve(
				path.dirname(fileURLToPath(import.meta.url)),
				"../packages/tatzeroko-vscode/package.json",
			),
			"utf8",
		),
	);
	await verifyOpenVsx({
		extensionId: `${packageJson.publisher}.${packageJson.name}`,
		version,
		expectedTargets,
		sha256ByTarget: parseSha256Sums(
			readFileSync(path.join(folder, "SHA256SUMS"), "utf8"),
		),
		attempts,
	}).catch((error) => {
		console.error(
			`::error::${error.message}; see docs/releasing.md, "A partial publication"`,
		);
		process.exitCode = 1;
	});
}
