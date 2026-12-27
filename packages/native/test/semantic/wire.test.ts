import { createRequire } from "node:module";
import * as path from "node:path";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";
import {
	generateTypings,
	parseProject,
	WorkspaceModel,
} from "../../../core/src";
import { createWorkspace } from "./host";

/** The parts of the `lwc` types that check a wire configuration. */
const LWC = `
export class LightningElement { tabIndex: number; }
type Reactive<V, C> = V | { [K in keyof C & string]: C[K] extends V ? \`$\${K}\` : never }[keyof C & string];
export function wire<const Config extends Record<string, any>, const C = LightningElement>(
	adapter: { new (cb: (v: any) => void, c?: { tagName: string }): { update(config: Config, context?: Record<string, any>): void; connect(): void; disconnect(): void }; configSchema?: any },
	config?: { [K in keyof Config]?: Reactive<Config[K], C> },
): (target: any, key: any) => void;
`;

/**
 * The `lwc` package's own decorator types, version 9.7.2, from
 * `@lwc/engine-core`, which `lwc` re-exports them from. From LWC 8 on, the
 * value an adapter delivers is inferred from its constructor and checks the
 * property or handler it wires; they take standard decorators.
 */
const REAL_LWC = path.join(
	path.dirname(
		createRequire(__filename).resolve("@lwc/engine-core/package.json"),
	),
	"dist/index.d.ts",
);

/**
 * The `wire` declarations Salesforce's extension installs in
 * `.sfdx/typings/lwc/engine.d.ts`, as `@salesforce/lightning-lsp-common`
 * 4.12.13 ships them.
 */
const SALESFORCE_LWC = `
declare module "lwc" {
	export class LightningElement {}
	export function wire(adapter: WireAdapterConstructor | LegacyWireAdapterConstructor, config?: Record<string, any>): PropertyDecorator;
	type LegacyWireAdapterConstructor = (config?: any) => any;
	interface WireAdapter { update(config: Record<string, any>, context?: Record<string, any>): void; connect(): void; disconnect(): void }
	interface WireAdapterConstructor { new (callback: (value: any) => void): WireAdapter }
}
`;

/**
 * Compiler errors as "line code" for a script using generated declarations.
 * `lwc` is the text of `lwc` types, or the path of real ones; older types
 * take legacy decorators.
 */
function errors(
	script: string,
	lwc: { text: string } | { file: string } | { ambient: string } = {
		text: LWC,
	},
	experimentalDecorators = true,
): string[] {
	const ws = createWorkspace();
	ws.setModel(
		new WorkspaceModel([
			parseProject(
				"/w/sfdx-project.json",
				'{"packageDirectories":[{"path":"app"}]}',
			),
		]),
	);
	ws.update(
		"/w/app/C.cls",
		`public class C {
	public interface Shape {}
	public virtual class Base { @AuraEnabled public String name; }
	@AuraEnabled(cacheable=true) public static List<Base> find(String q, Integer max, List<Id> ids, Base in, Account acc) { return null; }
	@AuraEnabled public static Account account() { return null; }
	@AuraEnabled public static Shape shape() { return null; }
	@AuraEnabled public static void ping() {}
	@AuraEnabled public static void export() {}
}`,
	);
	const project = ws.model.projects[0];
	const typings = generateTypings(
		{ model: ws.model, apex: ws.apex, sobjects: ws.sobjects, lwc: ws.lwc },
		project,
	);
	const files = new Map<string, string>([
		...Object.entries(typings.files),
		...("text" in lwc ? [["/w/lwc.d.ts", lwc.text] as const] : []),
		...("ambient" in lwc ? [["/w/ambient.d.ts", lwc.ambient] as const] : []),
		["/w/main.ts", script],
	]);
	const options: ts.CompilerOptions = {
		strict: true,
		noEmit: true,
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		experimentalDecorators,
		// Errors in our own declarations would silently turn types into `any`.
		skipLibCheck: false,
		types: [],
		paths: {
			...("ambient" in lwc
				? {}
				: { lwc: ["text" in lwc ? "/w/lwc.d.ts" : lwc.file] }),
			...Object.fromEntries(
				Object.entries(typings.modules).map(([name, file]) => [name, [file]]),
			),
		},
	};
	const host = ts.createCompilerHost(options);
	const { fileExists, readFile } = host;
	host.fileExists = (f) => files.has(f) || fileExists(f);
	const directoryExists = host.directoryExists?.bind(host);
	host.directoryExists = (d) =>
		[...files.keys()].some((f) => f.startsWith(`${d}/`)) ||
		directoryExists?.(d) === true;
	host.readFile = (f) => files.get(f) ?? readFile(f);
	const getSourceFile = host.getSourceFile.bind(host);
	host.getSourceFile = (f, ...rest) => {
		const text = files.get(f);
		return text === undefined
			? getSourceFile(f, ...rest)
			: ts.createSourceFile(f, text, ts.ScriptTarget.ES2022, true);
	};
	const roots =
		"ambient" in lwc ? ["/w/main.ts", "/w/ambient.d.ts"] : ["/w/main.ts"];
	const program = ts.createProgram(roots, options, host);
	return ts.getPreEmitDiagnostics(program).map((d) => {
		const line = d.file?.getLineAndCharacterOfPosition(d.start ?? 0).line;
		return `${d.file?.fileName.replace(/^.*\//, "")}:${(line ?? -1) + 1} ${d.code}`;
	});
}

const HEADER = `import { LightningElement, wire } from "lwc";
import find from "@salesforce/apex/C.find";
import account from "@salesforce/apex/C.account";
import shape from "@salesforce/apex/C.shape";
import ping from "@salesforce/apex/C.ping";
import exported from "@salesforce/apex/C.export";
`;

describe("generated declarations in a compiler", () => {
	it("accept everything Apex accepts", () => {
		expect(
			errors(`${HEADER}export default class V extends LightningElement {
	recordId = "x"; limit = 5; ids: string[] = []; maybe: string | undefined;
	@wire(find, { q: "$recordId", max: 5 }) a: any;
	@wire(find, { q: "$a.data.id", max: "$limit", ids: "$ids" }) b: any;
	@wire(find) c: any;
	@wire(ping, {}) d: any;
	async f() {
		const rows = await find({ q: "a" });
		await find({ q: null, max: this.limit, ids: this.ids, in: { partial: 1 }, acc: { Name: "x" } });
		await find({ q: this.maybe });
		await ping(); await ping({}); await exported();
		const acc = await account(); const s = await shape();
		return [rows[0].name.length, rows[0].onlyOnSubclass.x, acc.Name.length, acc.Owner.Name, s.anything.at.all];
	}
}`),
		).toEqual([]);
	});

	it("have exact types, none of them silently any", () => {
		expect(
			errors(`${HEADER}type IsAny<T> = 0 extends 1 & T ? true : false;
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Result<F extends (...a: any) => any> = Awaited<ReturnType<F>>;
type Params<F extends (...a: any) => any> = NonNullable<Parameters<F>[0]>;
export const checks: [
	IsAny<typeof find>, IsAny<Result<typeof find>>, IsAny<Result<typeof find>[0]>,
	Same<Result<typeof find>[0]["name"], string>, Same<Result<typeof ping>, void>,
	Same<Params<typeof find>["q"], string | null | undefined>,
	Same<Params<typeof find>["ids"], string[] | null | undefined>,
	Same<Params<typeof find>["in"], unknown>,
] = [false, false, false, true, true, true, true, true];
`),
		).toEqual([]);
	});

	it("still catch clear mistakes", () => {
		expect(
			errors(`${HEADER}export default class V extends LightningElement {
	@wire(find, { nope: "x" }) a: any;
	@wire(find, { q: 1 }) b: any;
	async f() {
		await find({ nope: 1 });
		await find({ q: 1 });
	}
}`),
		).toEqual([
			"main.ts:8 2353",
			"main.ts:9 2322",
			"main.ts:11 2353",
			"main.ts:12 2322",
		]);
	});

	it("types what a wired property and handler receive, with the real lwc types", () => {
		expect(
			errors(
				`${HEADER}type Rows = Awaited<ReturnType<typeof find>>;
type Record = Awaited<ReturnType<typeof account>>;
export default class V extends LightningElement {
	@wire(find) wired?: { data?: Rows; error?: unknown };
	@wire(find) handler(value: { data?: Rows; error?: unknown }) { return value; }
	@wire(find, { q: "$plain" }) reactive?: { data?: Rows; error?: unknown };
	@wire(account) record?: { data?: Record; error?: unknown };
	// @ts-expect-error a wired property receives the wrapper, not the result
	@wire(find) bare?: Rows;
	// @ts-expect-error a wired handler receives the wrapper too
	@wire(find) poisoned(value: Rows) { return value; }
	// @ts-expect-error data has the method's result type, not any other
	@wire(find) wrongData?: { data?: string; error?: unknown };
	// @ts-expect-error a handler's data has it too
	@wire(find) wrongHandler(value: { data?: number }) { return value; }
	plain = "x";
	async f() {
		// Called directly, the method still returns its result.
		const rows = await find({ q: "x" });
		const name: string | null | undefined = rows[0].name;
		// @ts-expect-error the result's members, not the wrapper's
		rows.data;
		return name;
	}
}`,
				{ file: REAL_LWC },
				false,
			),
		).toEqual([]);
	});

	// A decorator cannot give the member it decorates a type, so a wired value
	// is typed only by an annotation. These need nothing from `lwc`.
	const ANNOTATIONS = `type Imperative = { data?: Awaited<ReturnType<typeof find>>; error?: unknown };
type Delivered = Parameters<ConstructorParameters<typeof find>[0]>[0];
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
export const same: [
	Same<Delivered["data"], Awaited<ReturnType<typeof find>> | undefined>,
	Same<Delivered["error"], unknown>,
] = [true, true];
declare function refreshApex(value: any): Promise<any>;
`;

	it("accept both wire annotations, refreshApex and the adapter's methods, with the real lwc types", () => {
		expect(
			errors(
				`${HEADER}${ANNOTATIONS}import type { WireAdapterConstructor } from "lwc";
// Either shape \`wire\` accepts, as issue 48's contributor extracts it.
type WireResult<V> = V extends WireAdapterConstructor<any, infer T, any> ? T
	: V extends { adapter: WireAdapterConstructor<any, infer T, any> } ? T : never;
export const utility: Same<WireResult<typeof find>, Delivered> = true;
export default class V extends LightningElement {
	@wire(find) property?: Imperative;
	@wire(find) delivered?: Delivered;
	@wire(find) handler({ data, error }: Imperative) { return data?.[0].name ?? error; }
	@wire({ adapter: find }) wrapped?: Delivered;
	f() {
		const adapter = new find(() => {});
		adapter.update({ q: "$x" }); adapter.connect(); adapter.disconnect();
		return refreshApex(this.property);
	}
}`,
				{ file: REAL_LWC },
				false,
			),
		).toEqual([]);
	});

	it("leave an unannotated wired property or handler implicitly any", () => {
		expect(
			errors(
				`${HEADER}export default class V extends LightningElement {
	@wire(find) property;
	@wire(find) handler(value) { return value; }
}`,
				{ file: REAL_LWC },
				false,
			),
		).toEqual(["main.ts:8 7008", "main.ts:9 7006"]);
	});

	it("accept the same annotations with the types Salesforce installs, which check none", () => {
		expect(
			errors(
				`${HEADER}${ANNOTATIONS}export default class V extends LightningElement {
	@wire(find, { q: "$x" }) property?: Imperative;
	@wire(find) delivered?: Delivered;
	@wire(find) handler({ data, error }: Imperative) { return data?.[0].name ?? error; }
	// Not reported: these types declare the callback as \`(value: any)\`.
	@wire(find) unchecked?: number;
	f() { return refreshApex(this.property); }
}`,
				{ ambient: SALESFORCE_LWC },
			),
		).toEqual([]);
	});
});
