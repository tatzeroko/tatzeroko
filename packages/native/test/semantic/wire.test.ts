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
 * The `lwc` decorator types from LWC 8 on: the value an adapter delivers is
 * inferred from its constructor and checks the property or handler it wires.
 */
const STANDARD_LWC = `
export class LightningElement { tabIndex: number; }
type Reactive<V, C> = V | { [K in keyof C & string]: C[K] extends V ? \`$\${K}\` : never }[keyof C & string];
interface WireAdapter<Config> { update(config: Config, context?: Record<string, any>): void; connect(): void; disconnect(): void; }
interface WireAdapterConstructor<Config extends Record<string, any>, Value> {
	new (callback: (value: Value) => void, sourceContext?: { tagName: string }): WireAdapter<Config>;
	configSchema?: Record<keyof Config, "optional" | "required">;
}
interface WireDecorator<Value, Class> {
	(target: unknown, context: ClassFieldDecoratorContext<Class, Value | undefined> | ClassMethodDecoratorContext<Class, Value extends (value: any) => any ? Value : (this: Class, value: Value) => void>): void;
}
export function wire<const Config extends Record<string, any>, const Value = any, const Class = LightningElement>(
	adapter: WireAdapterConstructor<Config, Value>,
	config?: { [K in keyof Config]?: Reactive<Config[K], Class> },
): WireDecorator<Value, Class>;
`;

/**
 * Compiler errors as "line code" for a script using generated declarations.
 * Older `lwc` types take legacy decorators; LWC 8's infer the wired value and
 * need the standard ones.
 */
function errors(
	script: string,
	lwc = LWC,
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
		["/w/lwc.d.ts", lwc],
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
			lwc: ["/w/lwc.d.ts"],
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
	const program = ts.createProgram(["/w/main.ts"], options, host);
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

	it("types what a wired property and handler receive, not the bare result", () => {
		expect(
			errors(
				`${HEADER}type Rows = Awaited<ReturnType<typeof find>>;
type Wired = { data?: Rows; error?: unknown };
type IsAny<T> = 0 extends 1 & T ? true : false;
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
export default class V extends LightningElement {
	@wire(find) wired!: Wired;
	// @ts-expect-error a wired property receives the wrapper, not the result
	@wire(find) bare: Rows = [];
	@wire(find) handler(value: Wired) {
		const same: Same<NonNullable<typeof value.data>, Rows> = true;
		return same;
	}
	// @ts-expect-error a wired handler receives the wrapper too
	@wire(find) poisoned(value: Rows) { return value; }
	plain = "x";
	async f() {
		const direct: Same<Awaited<ReturnType<typeof find>>, Rows> = true;
		const same: Same<NonNullable<typeof this.wired.data>, Rows> = true;
		const notAny: IsAny<typeof this.wired> = false;
		const name: string = this.wired.data![0].name;
		const plain: string = this.plain;
		// @ts-expect-error the wrapper has data, not the rows' own members
		this.wired.name;
		// @ts-expect-error a non-wired property is unchanged
		this.plain.gone;
		return [direct, same, notAny, name, plain];
	}
}`,
				STANDARD_LWC,
				false,
			),
		).toEqual([]);
	});
});
