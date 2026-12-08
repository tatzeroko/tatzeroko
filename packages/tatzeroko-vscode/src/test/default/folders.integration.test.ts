import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { poll } from "../support";

const root = process.env.TZ_TEST_WORKSPACE ?? "";
const at = (file: string) => path.join(root, "force-app/main", file);

/** Longest wait for VS Code to report a folder moved on disk. */
const REPORT_MS = 5000;
/** Times a move is made before VS Code is taken to never report it. */
const MOVE_ATTEMPTS = 3;
/** Longest wait for navigation to follow a reported move. */
const STEP_MS = 30000;

suite("Folders moved on disk", () => {
	// Another tool, such as git, moves a component's folder while it is
	// closed: the editor reports one event for the folder, none for its files.
	test("goes to a component at its new place after its folder moved", async function () {
		this.timeout(4 * (MOVE_ATTEMPTS * REPORT_MS + STEP_MS));
		await vscode.extensions
			.getExtension("tatzeroko.tatzeroko-vscode")
			?.activate();

		const original = at("default/lwc/contactCard");
		// Into the project's other package folder, which exists from the
		// start: on Linux, VS Code was seen to report nothing moved out of a
		// folder created after it started.
		const moved = path.join(
			root,
			"packages/feature-a/main/default/lwc/contactCard",
		);
		const template = await vscode.workspace.openTextDocument(
			at("default/lwc/contactList/contactList.html"),
		);
		const tagAt = template.positionAt(
			template.getText().indexOf("c-contact-card ") + 2,
		);
		const definitions = async () =>
			(
				await vscode.commands.executeCommand<
					Array<vscode.Location | vscode.LocationLink>
				>("vscode.executeDefinitionProvider", template.uri, tagAt)
			).map((l) =>
				path.relative(
					root,
					"targetUri" in l ? l.targetUri.fsPath : l.uri.fsPath,
				),
			);
		const settle = async (folder: string, step: string) => {
			const expected = path.relative(root, `${folder}/contactCard.js`);
			const started = Date.now();
			const found = await poll(
				definitions,
				(list) => list.includes(expected),
				STEP_MS,
			);
			console.log(
				`${step}: ${Date.now() - started} ms ${JSON.stringify(found)}`,
			);
			assert.ok(
				found.includes(expected),
				`${step}: ${JSON.stringify(found)}; reported: ${JSON.stringify(reported)}`,
			);
			assert.ok(
				found.every(
					(file) => !file.includes(path.relative(root, from(folder))),
				),
				`${step}: still at the old place: ${JSON.stringify(found)}`,
			);
		};
		const from = (folder: string) => (folder === moved ? original : moved);

		// What VS Code reported, as `created <path>` or `deleted <path>`, in
		// its own spelling of paths (on Windows, a lower-case drive letter).
		const reported: string[] = [];
		const watcher = vscode.workspace.createFileSystemWatcher("**/*");
		watcher.onDidCreate((uri) => {
			reported.push(`created ${uri.fsPath}`);
		});
		watcher.onDidDelete((uri) => {
			reported.push(`deleted ${uri.fsPath}`);
		});
		// Evidence only: with events for the files too, main would pass as well.
		let fileEvents = 0;
		const fileWatcher = vscode.workspace.createFileSystemWatcher(
			"**/lwc/contactCard/*",
		);
		fileWatcher.onDidCreate(() => {
			fileEvents++;
		});

		/**
		 * The events that report a folder's side of a move: for the folder, or
		 * for a folder above it that the move created or emptied, as VS Code
		 * reports only the topmost.
		 */
		const sideEvents = (kind: string, folder: string) => {
			const events: string[] = [];
			for (let at = folder; at !== root; at = path.dirname(at)) {
				events.push(`${kind} ${vscode.Uri.file(at).fsPath}`);
			}
			return events;
		};
		/** Moves the folder; true once VS Code has reported both its sides. */
		const move = async (to: string) => {
			const sides = [
				sideEvents("deleted", from(to)),
				sideEvents("created", to),
			];
			const reportedBefore = reported.length;
			fs.mkdirSync(path.dirname(to), { recursive: true });
			fs.renameSync(from(to), to);
			const isReported = () => {
				const since = reported.slice(reportedBefore);
				return sides.every((events) =>
					events.some((event) => since.includes(event)),
				);
			};
			return poll(isReported, Boolean, REPORT_MS);
		};
		/**
		 * Moves the folder until VS Code reports both its sides. Its watchers
		 * sometimes report nothing, to any extension, and a move not reported
		 * cannot show anything of Tatzeroko's, so it is moved back and made
		 * again, as by a tool trying again.
		 */
		const moveOnDisk = async (to: string, step: string) => {
			for (let attempt = 1; attempt <= MOVE_ATTEMPTS; attempt++) {
				const reportedBefore = reported.length;
				if (await move(to)) {
					return;
				}
				console.log(
					`${step}: VS Code did not report both sides, attempt ${attempt}: ${JSON.stringify(reported.slice(reportedBefore))}`,
				);
				// Back, waiting for that to be reported, so that no late event of
				// this attempt arrives after the next.
				await move(from(to));
			}
			assert.fail(
				`${step}: VS Code did not report both sides in ${MOVE_ATTEMPTS} attempts`,
			);
		};

		try {
			await settle(original, "before the move");
			await moveOnDisk(moved, "move");
			await settle(moved, "after the move");
			await moveOnDisk(original, "move back");
			await settle(original, "after the move back");
			console.log(`events for the component's files: ${fileEvents}`);
		} finally {
			watcher.dispose();
			fileWatcher.dispose();
			if (fs.existsSync(moved)) {
				fs.renameSync(moved, original);
			}
		}
	});
});
