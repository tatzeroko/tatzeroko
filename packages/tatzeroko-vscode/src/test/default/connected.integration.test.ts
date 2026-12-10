import * as assert from "node:assert";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
	completionLabels,
	memberLabels,
	openProbe,
	readyStatus,
} from "../apex-features";
import { poll } from "../support";

// An org schema snapshot, written to the extension's cache as a sync would,
// answers in the project bound to it; nothing here contacts an org. The
// binding is a user setting of this throw-away profile, not the workspace's.

const ALIAS = "tz-test";
const ORG = "00DTST000000001";
const USER = "005TST000000001";
const CAPTURED = "2026-12-11T08:00:00Z";

/** The files of one snapshot, in the cache's documented format. */
const writeSnapshot = (cache: string) => {
	const folder = path.join(cache, "orgs", ORG, USER, "schema");
	const data = `${[
		`{"format":1,"kind":"schema","orgId":"${ORG}","userId":"${USER}","capturedAt":"${CAPTURED}","objects":[`,
		`{"name":"Probe__c","fields":[`,
		`{"name":"OrgOnly__c","type":"date"}`,
		"]}",
		"]}",
	].join("\n")}\n`;
	const digest = createHash("sha256").update(data, "utf8").digest("hex");
	fs.mkdirSync(path.join(folder, "gen-1"), { recursive: true });
	fs.writeFileSync(path.join(folder, "gen-1", "data.json"), data);
	fs.writeFileSync(
		path.join(folder, "current.json"),
		JSON.stringify({
			format: 1,
			kind: "schema-pointer",
			orgId: ORG,
			userId: USER,
			generation: 1,
			digest: `sha256:${digest}`,
			capturedAt: CAPTURED,
			isComplete: true,
			missingObjects: [],
		}),
	);
	fs.mkdirSync(path.join(cache, "aliases"), { recursive: true });
	fs.writeFileSync(
		path.join(cache, "aliases", `${ALIAS}.json`),
		JSON.stringify({
			format: 1,
			kind: "alias",
			alias: ALIAS,
			orgId: ORG,
			userId: USER,
			resolvedAt: CAPTURED,
		}),
	);
};

const bindings = () => vscode.workspace.getConfiguration("tatzeroko");

/** Definitions at the end of `needle` that open an org document. */
const orgDefinitions = (document: vscode.TextDocument, needle: string) => {
	const offset = document.getText().indexOf(needle);
	assert.ok(offset >= 0, `${needle} is not in ${document.fileName}`);
	return poll(
		async () =>
			(
				(await vscode.commands.executeCommand<
					Array<vscode.Location | vscode.LocationLink>
				>(
					"vscode.executeDefinitionProvider",
					document.uri,
					document.positionAt(offset + needle.length - 1),
				)) ?? []
			)
				.map((found) =>
					"targetUri" in found
						? new vscode.Location(found.targetUri, found.targetRange)
						: found,
				)
				.filter(({ uri }) => uri.scheme === "tatzeroko-org"),
		(found) => found.length > 0,
		120000,
	);
};

suite("Org schema snapshots", () => {
	test("answer in the bound project once bound, and stop when unbound", async () => {
		const status = await readyStatus();
		const cache = /Org schema cache: (.+)/.exec(status)?.[1]?.trim();
		assert.ok(cache, status);
		writeSnapshot(cache);

		const document = await openProbe();
		const editor = await vscode.window.showTextDocument(document);
		const anchor = document.getText().indexOf("\t\tContact person");
		await editor.edit((edit) =>
			edit.insert(
				document.positionAt(anchor),
				"\t\tProbe__c seen; Object value = seen.OrgOnly__c;\n\t\tProbe__c bound; bound.\n",
			),
		);
		try {
			const before = await memberLabels(document, "bound.", "Score__c");
			assert.ok(!before.includes("OrgOnly__c"), before.join(", "));

			await bindings().update(
				"experimental.orgBindings",
				{ ".": ALIAS },
				vscode.ConfigurationTarget.Global,
			);
			const after = await memberLabels(document, "bound.", "OrgOnly__c");
			assert.ok(after.includes("Score__c"), after.join(", "));
			assert.match(
				await vscode.commands.executeCommand<string>("tatzeroko.showStatus"),
				new RegExp(`org ${ORG}, user ${USER}, as that user sees it`),
			);

			// The definition opens a read-only document of the generation that
			// answered, at the field's name; nothing is written for it.
			const [target] = await orgDefinitions(document, "seen.OrgOnly__c");
			assert.strictEqual(
				target.uri.toString(true),
				`tatzeroko-org:/${ORG}/${USER}/1/Probe__c`,
			);
			const shown = await vscode.workspace.openTextDocument(target.uri);
			assert.strictEqual(shown.getText(target.range), "OrgOnly__c");
			assert.match(
				shown.getText(),
				new RegExp(`Org ${ORG}, user ${USER}, generation 1`),
			);

			await bindings().update(
				"experimental.orgBindings",
				undefined,
				vscode.ConfigurationTarget.Global,
			);
			// The notification has no reply: wait for the snapshot to go.
			const unbound = await poll(
				() => completionLabels(document, "bound."),
				(labels) =>
					labels.includes("Score__c") && !labels.includes("OrgOnly__c"),
				120000,
			);
			assert.ok(!unbound.includes("OrgOnly__c"), unbound.join(", "));
		} finally {
			await bindings().update(
				"experimental.orgBindings",
				undefined,
				vscode.ConfigurationTarget.Global,
			);
			await vscode.commands.executeCommand("workbench.action.files.revert");
			fs.rmSync(cache, { recursive: true, force: true });
		}
	});
});
