import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { TextDocument } from "vscode-languageserver-textdocument";
import { startProtocolSession } from "./protocol";

const base = `public virtual class Base {
	public Base(Integer count) {}
	public List<String> names {get; set;}
	public Integer size;
	/** Writes a message. */
	public static String send(String message) { return message; }
	public static String send(Integer count) { return 'count'; }
}`;
const caller = `public class Caller extends Base {
	public interface Callback { void apply(); }
	public Caller() { super(0); }
	public void run(String parameter) {
		List<String> local = names;
		local.add(parameter);
		size = 1;
		Base.send(1);
		Base.send(null);
		Base other = new Base(2);
	}
}`;

it.each([
	true,
	false,
	"true",
	undefined,
])("routes Apex declaration hovers with option %s", async (option) => {
	const root = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "tz-hover-")),
	);
	const folder = path.join(root, "force-app/classes");
	fs.mkdirSync(folder, { recursive: true });
	fs.writeFileSync(
		path.join(root, "sfdx-project.json"),
		JSON.stringify({
			namespace: "team",
			packageDirectories: [{ path: "force-app" }],
		}),
	);
	fs.writeFileSync(path.join(folder, "Base.cls"), base);
	const file = path.join(folder, "Caller.cls");
	fs.writeFileSync(file, caller);
	const session = await startProtocolSession({
		workspaceFolders: [{ uri: pathToFileURL(root).href, name: "w" }],
		initializationOptions: { apexDeclarationHover: option },
	});
	try {
		const { client } = session;
		await vi.waitFor(
			async () => {
				const status = await client.sendRequest<{ projects: number }>(
					"tatzeroko/status",
				);
				expect(status.projects).toBe(1);
			},
			{ timeout: 5000 },
		);
		const uri = pathToFileURL(file).href;
		const document = TextDocument.create(uri, "apex", 1, caller);
		await client.sendNotification("textDocument/didOpen", {
			textDocument: { uri, languageId: "apex", version: 1, text: caller },
		});
		const hover = async (needle: string) => {
			const offset = caller.indexOf(needle);
			expect(offset).toBeGreaterThanOrEqual(0);
			const answer = await client.sendRequest<{
				contents: { value: string };
			} | null>("textDocument/hover", {
				textDocument: { uri },
				position: document.positionAt(offset + 1),
			});
			return answer?.contents.value;
		};
		if (option !== true) {
			expect(await hover("send(1)")).toBeUndefined();
			return;
		}
		expect(await hover("send(1)")).toContain("String send(Integer count)");
		expect(await hover("send(1)")).toContain("team.Base");
		expect(await hover("send(null)")).toBeUndefined();
		expect(await hover("local.add")).toContain("List<String> local");
		expect(await hover("parameter);")).toContain("String parameter");
		expect(await hover("names;")).toContain("List<String> names");
		expect(await hover("size =")).toContain("Integer size");
		expect(await hover("Base {")).toContain("class Base");
		// The resolver identifies the class at a construction site.
		expect(await hover("Base(2)")).toContain("class Base");
		expect(await hover("Caller()")).toContain("Caller()");
		expect(await hover("Callback")).toContain("interface Callback");
		expect(await hover("String parameter")).toBeUndefined();
		await client.sendNotification("textDocument/didChange", {
			textDocument: { uri, version: 2 },
			contentChanges: [
				{
					text: caller
						.replace("String parameter", "Object parameter")
						.slice(0, -4),
				},
			],
		});
		expect(await hover("parameter);")).toContain("Object parameter");
	} finally {
		await session.stop();
		fs.rmSync(root, { recursive: true, force: true });
	}
});
