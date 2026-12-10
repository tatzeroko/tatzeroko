import * as assert from "node:assert";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { memberLabels, openProbe, readyStatus } from "../apex-features";

// `Tatzeroko: Sync Org Schemas` end to end against a fake org on this
// machine: the extension forks the sync process, which asks a fake `sf`,
// first on the PATH, for the session. No real CLI or org is involved.

const ALIAS = "tz-sync-test";
const ORG = "00DTST000000002";
const USER = "005TST000000002";
const TOKEN = `${ORG}!FAKE.sync.token`;

/** Answers the requests of a schema sync with one custom object. */
const answer = (url: string, authorization: string | undefined) => {
	if (authorization !== `Bearer ${TOKEN}`) {
		return { status: 401, body: [{ errorCode: "INVALID_SESSION_ID" }] };
	}
	switch (url) {
		case "/services/data/":
			return { status: 200, body: [{ version: "66.0" }] };
		case "/services/oauth2/userinfo":
			return {
				status: 200,
				body: {
					// biome-ignore lint/style/useNamingConvention: Salesforce's name for it
					organization_id: ORG,
					// biome-ignore lint/style/useNamingConvention: Salesforce's name for it
					user_id: USER,
				},
			};
		case "/services/data/v66.0/sobjects":
			return {
				status: 200,
				body: { sobjects: [{ name: "Probe__c", custom: true }] },
			};
		case "/services/data/v66.0/sobjects/Probe__c/describe":
			return {
				status: 200,
				body: {
					name: "Probe__c",
					fields: [{ name: "Synced__c", type: "boolean" }],
				},
			};
		default:
			return { status: 404, body: [{ errorCode: "NOT_FOUND" }] };
	}
};

/** An `sf` that gives the fake org's session for the test's alias only. */
const writeFakeCli = (folder: string, instanceUrl: string) => {
	const script = path.join(folder, "sf.js");
	const session = JSON.stringify({
		status: 0,
		result: { id: ORG, accessToken: TOKEN, instanceUrl },
	});
	fs.writeFileSync(
		script,
		`if (process.argv.slice(2).join(" ") !== "org display --target-org ${ALIAS} --json") process.exit(3);
process.stdout.write(${JSON.stringify(session)});
`,
	);
	// The extension host's executable runs scripts as Node with this variable.
	fs.writeFileSync(
		path.join(folder, "sf"),
		`#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${process.execPath}" "${script}" "$@"\n`,
		{ mode: 0o755 },
	);
	fs.writeFileSync(
		path.join(folder, "sf.cmd"),
		`@set ELECTRON_RUN_AS_NODE=1\r\n@"${process.execPath}" "${script}" %*\r\n`,
	);
};

const settings = () => vscode.workspace.getConfiguration("tatzeroko");

suite("Org schema sync", () => {
	test("syncs a bound alias into the cache, and the project then answers from it", async () => {
		const status = await readyStatus();
		const cache = /Org schema cache: (.+)/.exec(status)?.[1]?.trim();
		assert.ok(cache, status);

		const server = http.createServer((request, response) => {
			const { status: code, body } = answer(
				request.url ?? "",
				request.headers.authorization,
			);
			response.writeHead(code, {
				"content-type": "application/json",
				date: new Date().toUTCString(),
			});
			response.end(JSON.stringify(body));
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		const bin = fs.mkdtempSync(path.join(os.tmpdir(), "tz-fake-sf-"));
		writeFakeCli(
			bin,
			`http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		);
		const originalPath = process.env.PATH;
		process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;

		const document = await openProbe();
		const editor = await vscode.window.showTextDocument(document);
		const anchor = document.getText().indexOf("\t\tContact person");
		await editor.edit((edit) =>
			edit.insert(
				document.positionAt(anchor),
				"\t\tProbe__c synced; synced.\n",
			),
		);
		try {
			await settings().update(
				"experimental.orgBindings",
				{ ".": ALIAS },
				vscode.ConfigurationTarget.Global,
			);
			const results = await vscode.commands.executeCommand<
				Array<{ alias: string; result: { state: string; orgId?: string } }>
			>("tatzeroko.syncOrgSchemas");
			assert.deepStrictEqual(
				results.map(({ alias, result }) => [alias, result.state, result.orgId]),
				[[ALIAS, "complete", ORG]],
				JSON.stringify(results),
			);

			const labels = await memberLabels(document, "synced.", "Synced__c");
			assert.ok(labels.includes("Score__c"), labels.join(", "));
			assert.match(
				await vscode.commands.executeCommand<string>("tatzeroko.showStatus"),
				new RegExp(`org ${ORG}, user ${USER}, as that user sees it`),
			);
			for (const file of fs.readdirSync(cache, { recursive: true })) {
				const full = path.join(cache, String(file));
				if (fs.statSync(full).isFile()) {
					assert.ok(
						!fs.readFileSync(full, "utf8").includes("FAKE.sync"),
						`${file} holds the token`,
					);
				}
			}
		} finally {
			process.env.PATH = originalPath;
			await settings().update(
				"experimental.orgBindings",
				undefined,
				vscode.ConfigurationTarget.Global,
			);
			await vscode.commands.executeCommand("workbench.action.files.revert");
			await new Promise((done) => server.close(done));
			fs.rmSync(bin, { recursive: true, force: true });
			fs.rmSync(cache, { recursive: true, force: true });
		}
	});
});
