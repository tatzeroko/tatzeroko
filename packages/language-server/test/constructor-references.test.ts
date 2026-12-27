import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createWorkspaceService,
	type WorkspaceService,
} from "../src/workspace";
import { loadApex } from "./apex";

const CTOR = "app/classes/Ctor.cls";
const FILES: Record<string, string> = {
	"sfdx-project.json": '{"packageDirectories":[{"path":"app"}]}',
	[CTOR]: `public virtual class Ctor {
	public Ctor(Integer i) {}
	public Ctor(String s) {}
	public Ctor() { this(1); }
	public void go() {}
}
`,
	"app/classes/U.cls": `public class U {
	void f() {
		Ctor c = new Ctor(1);
		c.go();
		Object o = new Ctor('a');
		Object t = Ctor.class;
	}
}
`,
	"app/classes/Sub.cls": `public class Sub extends Ctor {
	public Sub() { super(2); }
}
`,
	"app/classes/Unrelated.cls": `public class Unrelated extends Other {
	public Unrelated() { super(3); Object o = new Other(); }
}
`,
	"app/classes/Other.cls": `public virtual class Other {
	public Other() {}
	public Other(Integer i) {}
}
`,
};

describe("references of a constructor", () => {
	let base: string;
	let service: WorkspaceService;
	const at = (file: string) => path.join(base, file);
	/** The uses of the declaration at `needle`, as `Class:line:certainty`. */
	const usesAt = async (needle: string, file = CTOR) =>
		(
			await service.references(
				at(file),
				FILES[file],
				FILES[file].indexOf(needle) + needle.indexOf("("),
			)
		)
			.map((use) => {
				const text = fs.readFileSync(use.file, "utf8");
				const line = text.slice(0, use.offset).split("\n").length;
				const word = text.slice(use.offset, use.offset + use.length);
				return `${path.basename(use.file, ".cls")}:${line}:${word}`;
			})
			.sort();

	beforeAll(async () => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tz ctor ")));
		for (const [file, text] of Object.entries(FILES)) {
			fs.mkdirSync(path.dirname(at(file)), { recursive: true });
			fs.writeFileSync(at(file), text);
		}
		service = createWorkspaceService({
			apex: loadApex(),
			roots: [base],
			onTypings: () => {},
		});
		await service.initialize();
	});
	afterAll(async () => {
		await service.dispose();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it("lists the calls of one overload, chained ones included", async () => {
		expect(await usesAt("Ctor(Integer")).toEqual([
			"Ctor:4:this",
			"Sub:2:super",
			"U:3:Ctor",
		]);
		expect(await usesAt("Ctor(String")).toEqual(["U:5:Ctor"]);
		expect(await usesAt("Ctor() {")).toEqual([]);
	});

	it("leaves a method's references as they were", async () => {
		expect(await usesAt("go()")).toEqual(["U:4:go"]);
	});
});
