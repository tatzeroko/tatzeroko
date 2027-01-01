import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	CancellationToken,
	type Connection,
	type DefinitionParams,
	type Location,
	type LocationLink,
	type TextDocuments,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { createConnectedSchemas } from "../src/connected";
import type { ServerOptions } from "../src/context";
import { decorateLanguageHandlers } from "../src/handlers";
import {
	createWorkspaceService,
	type WorkspaceService,
} from "../src/workspace";
import { loadApex } from "./apex";
import { IGNORED_LANGUAGES } from "./ignored-languages";

type DefinitionHandler = (
	params: DefinitionParams,
	token: CancellationToken,
) => Promise<Location | Location[] | LocationLink[] | null>;

const CARD = `import { api, LightningElement } from "lwc";

export default class ContactCard extends LightningElement {
	@api contactId;

	handleClick() {
		this.dispatchEvent(new CustomEvent("select", { detail: this.contactId }));
	}
}
`;

const LIST = `<template>
	<c-contact-card contact-id={selectedId} onselect={handleClick}></c-contact-card>
<template for:each={rows} for:item="row">{row.title}</template>
</template>
`;

const FILES: Record<string, string> = {
	"app/sfdx-project.json":
		'{"packageDirectories":[{"path":"src"}],"sourceApiVersion":"62.0"}',
	"app/src/lwc/contactCard/contactCard.js": CARD,
	"app/src/lwc/contactList/contactList.html": LIST,
	"app/src/lwc/contactList/contactList.js":
		"import { LightningElement } from 'lwc';\nexport default class ContactList extends LightningElement {}\n",
};

describe("definitions", () => {
	let root: string;
	let service: WorkspaceService;

	beforeAll(async () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "tz-defs-"));
		root = fs.realpathSync(base);
		for (const [file, text] of Object.entries(FILES)) {
			fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			fs.writeFileSync(path.join(root, file), text);
		}
		service = createWorkspaceService({
			apex: loadApex(),
			roots: [root],
			onTypings: () => {},
			lwcTemplateNavigation: true,
		});
		await service.initialize();
	});

	afterAll(() => {
		service.dispose();
		fs.rmSync(root, { recursive: true, force: true });
	});

	/** The definition handler as the server registers it, over `service`. */
	const handlerFor = (
		options: ServerOptions = {},
		over: { service?: WorkspaceService; canLinkDefinitions?: boolean } = {},
	): DefinitionHandler => {
		let definition: DefinitionHandler | undefined;
		// Only the registrations are needed; the other handlers are not called.
		const connection = new Proxy(
			{},
			{
				get: (_, name) =>
					name === "languages"
						? IGNORED_LANGUAGES
						: (handler: DefinitionHandler): void => {
								if (name === "onDefinition") {
									definition = handler;
								}
							},
			},
		) as unknown as Connection;
		const documents = {
			get: (uri: string) =>
				TextDocument.create(
					uri,
					"html",
					1,
					fs.readFileSync(fileURLToPath(uri), "utf8"),
				) as TextDocument,
		} as unknown as TextDocuments<TextDocument>;
		decorateLanguageHandlers({
			connection,
			documents,
			state: {
				service: over.service ?? service,
				options,
				canLinkDefinitions: over.canLinkDefinitions ?? true,
				connected: createConnectedSchemas(),
				canWatchFiles: false,
				canFollowWorkspaceFolders: false,
			},
			lastEdit: () => undefined,
		});
		if (!definition) {
			throw new Error("no definition handler registered");
		}
		return definition;
	};

	const definitionAt = async (
		file: string,
		marker: string,
		delta = 1,
		canLinkDefinitions = true,
	) => {
		const text = FILES[file];
		const document = TextDocument.create("file:///x", "html", 1, text);
		const answers =
			(await handlerFor({}, { canLinkDefinitions })(
				{
					textDocument: { uri: pathToFileURL(path.join(root, file)).href },
					position: document.positionAt(text.indexOf(marker) + delta),
				},
				CancellationToken.None,
			)) ?? [];
		const all = Array.isArray(answers) ? answers : [answers];
		// Answers name files as URLs, whose drive letter differs in case.
		const fileOf = (uri: string) =>
			path.relative(root, fileURLToPath(uri)).split(path.sep).join("/");
		return all.map((answer) =>
			"targetUri" in answer
				? {
						file: fileOf(answer.targetUri),
						targetRange: answer.targetRange,
						targetSelectionRange: answer.targetSelectionRange,
					}
				: {
						file: fileOf(answer.uri),
						range: answer.range,
					},
		);
	};

	it("navigates from a loop expression to its local declaration", async () => {
		const file = "app/src/lwc/contactList/contactList.html";
		const character = LIST.split("\n")[2].indexOf('"row"') + 1;
		expect(await definitionAt(file, "row.title")).toEqual([
			{
				file,
				range: {
					start: { line: 2, character },
					end: { line: 2, character: character + 3 },
				},
			},
		]);
	});
	const card = "app/src/lwc/contactCard/contactCard.js";

	it("shows one place for an attribute: the whole @api declaration, the name selected", async () => {
		// VS Code's definition results are laid over each other by target range
		// (`ReferencesModel`), and the target selection range is what it selects.
		expect(
			await definitionAt(
				"app/src/lwc/contactList/contactList.html",
				"contact-id=",
			),
		).toEqual([
			{
				file: card,
				targetRange: {
					start: { line: 3, character: 1 },
					end: { line: 3, character: 16 },
				},
				targetSelectionRange: {
					start: { line: 3, character: 6 },
					end: { line: 3, character: 15 },
				},
			},
		]);
	});

	it("returns Locations when the client does not support definition links", async () => {
		expect(
			await definitionAt(
				"app/src/lwc/contactList/contactList.html",
				"contact-id=",
				1,
				false,
			),
		).toEqual([
			{
				file: card,
				range: {
					start: { line: 3, character: 6 },
					end: { line: 3, character: 15 },
				},
			},
		]);
	});

	it("still answers once for a component tag, without a declaration", async () => {
		expect(
			await definitionAt(
				"app/src/lwc/contactList/contactList.html",
				"<c-contact-card",
				3,
			),
		).toEqual([
			{
				file: card,
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 0 },
				},
			},
		]);
	});
});
