import * as path from "node:path";
import { renderApexDocBlock } from "../apex/apex-doc";
import type { ApexEngine, ImportableApexMethod } from "../apex/engine";
import type { Position } from "../apex/position";
import type { LwcIndex } from "../lwc/lwc-index";
import { moduleOf, type NamedKind } from "../metadata/named";
import type { NamedIndex } from "../metadata/named-index";
import type { SObjectIndex } from "../metadata/sobject-index";
import type { SalesforceProject, WorkspaceModel } from "../workspace/model";
import { ApexTypeMapper } from "./apex-types";
import { type Mapping, sourceMap } from "./source-map";

/** What a generated module declares, for readers that answer about its import. */
export type ScriptDeclaration =
	/** An Apex method: the module's default export is the method. */
	| { readonly kind: "method"; readonly signature: string }
	/** A named value: a label, permission, resource, channel or schema entry. */
	| {
			readonly kind: "value";
			readonly type: string;
			readonly documentation?: string;
	  };

/** Declarations of one project. Nothing here is written to disk. */
export type ProjectTypings = {
	readonly root: string;
	/** Module name to the file that declares it, virtual or real. */
	readonly modules: Readonly<Record<string, string>>;
	/** Virtual path to content. Paths are inside the project but do not exist. */
	readonly files: Readonly<Record<string, string>>;
	/** Module name to what it declares, in the same terms the file is written from. */
	readonly declarations: Readonly<Record<string, ScriptDeclaration>>;
};

/** One method's declaration file, and everything it was written from. */
type RenderedMethod = {
	readonly inputs: ReadonlyArray<string | number | undefined>;
	readonly text: string;
	readonly map: string;
	readonly signature: string;
};

/**
 * Method declarations of earlier generations, by project root and then by
 * declaration file. Its owner passes it to every generation, so that a method
 * whose inputs are unchanged is not written again.
 */
export type TypingsCache = Map<string, ReadonlyMap<string, RenderedMethod>>;

/** The indexes declarations are generated from. */
export type TypingInput = {
	readonly model: WorkspaceModel;
	/** Without it, no Apex method has a module. */
	readonly apex: ApexEngine | undefined;
	readonly sobjects: SObjectIndex;
	readonly lwc: LwcIndex;
	/** Labels, custom permissions, static resources and message channels. */
	readonly named?: NamedIndex;
};

/** Marks virtual paths. Must match the TypeScript plugin. */
export const VIRTUAL_FOLDER = "/.tatzeroko-virtual/";

/** Prefix of the modules through which components import Apex methods. */
export const APEX_MODULE = "@salesforce/apex/";

/**
 * Declarations for the modules a project's components can import: Apex
 * methods and the shapes they use, components, named metadata and imported
 * schema. Named metadata and schema never replace a module already declared.
 */
export function generateTypings(
	input: TypingInput,
	project: SalesforceProject,
	cache?: TypingsCache,
): ProjectTypings {
	const virtualFolder = `${project.root}${VIRTUAL_FOLDER}`;
	const mapper = new ApexTypeMapper(input.apex, input.sobjects);
	const modules: Record<string, string> = {};
	const files: Record<string, string> = {};
	const declarations: Record<string, ScriptDeclaration> = {};
	const previous = cache?.get(project.root);
	// Only this generation's methods are kept, so removed ones are dropped.
	const rendered = new Map<string, RenderedMethod>();
	for (const method of input.apex?.importableMethods(project.root) ?? []) {
		const file = `${virtualFolder}apex/${method.module.slice(APEX_MODULE.length)}.d.ts`;
		modules[method.module] = file;
		const declaration = renderMethod(file, method, mapper, previous?.get(file));
		rendered.set(file, declaration);
		files[file] = declaration.text;
		files[`${file}.map`] = declaration.map;
		declarations[method.module] = {
			kind: "method",
			signature: declaration.signature,
		};
	}
	cache?.set(project.root, rendered);

	// Shapes are collected while methods render, so they are written after.
	if (Object.keys(modules).length > 0) {
		renderShapes(`${virtualFolder}shapes.d.ts`, mapper, files);
	}

	for (const [module, file] of input.lwc.components(project)) {
		modules[module] = file;
	}

	const entries: NamedEntry[] = [];
	const addNamedEntry = (entry: NamedEntry) => {
		if (modules[entry.module] !== undefined) {
			return;
		}

		modules[entry.module] =
			`${virtualFolder}${NAMED_FOLDER}${namedExport(entry.module)}.d.ts`;
		declarations[entry.module] = {
			kind: "value",
			type: entry.type,
			...(entry.doc !== undefined ? { documentation: entry.doc } : {}),
		};
		entries.push(entry);
	};
	for (const definition of input.named?.visible(project) ?? []) {
		addNamedEntry({
			module: moduleOf(definition, definition.namespace),
			type: NAMED_TYPES[definition.kind],
			source: {
				file: definition.file,
				position: definition.position,
				length: definition.length,
			},
			...(definition.value !== undefined ? { doc: definition.value } : {}),
		});
	}
	for (const entry of schemaImports(input, project)) {
		addNamedEntry(entry);
	}

	if (entries.length > 0) {
		renderNamed(`${virtualFolder}${NAMED_FILE}`, entries, files);
	}

	return { root: project.root, modules, files, declarations };
}

/**
 * Labels and the like are declared together in one file, the only one sent.
 * Each module's file is a one-line re-export that follows from its name, so
 * consumers make it themselves: see `namedStub`.
 */
export const NAMED_FILE = "named.d.ts";
/** Folder of the named modules' re-export files, beside `NAMED_FILE`. */
export const NAMED_FOLDER = "named/";

/**
 * Name of a module's declaration in the named file: `/` becomes `$` and `.`
 * becomes `$$`. Names never hold `$`, so no two modules share one.
 */
export const namedExport = (module: string) =>
	module
		.slice("@salesforce/".length)
		.replace(/[/.]/g, (c) => (c === "/" ? "$" : "$$"));

/** The text of a module's file in the named folder, or undefined for others. */
export function namedStub(file: string): string | undefined {
	const match = /\/named\/([\w$]+)\.d\.ts$/.exec(file);

	return match && file.includes(`${VIRTUAL_FOLDER}${NAMED_FOLDER}`)
		? `export { ${match[1]} as default } from "../named";\n`
		: undefined;
}

/** The typings with every file written out, stubs included. */
export function expandTypings(typings: ProjectTypings): ProjectTypings {
	const files = { ...typings.files };
	for (const file of Object.values(typings.modules)) {
		const stub = files[file] === undefined ? namedStub(file) : undefined;
		if (stub !== undefined) {
			files[file] = stub;
		}
	}

	return { ...typings, files };
}

/** Valid Apex method names that cannot name a JavaScript constant. */
const RESERVED_WORDS = new Set(
	"arguments await case const debugger default delete enum eval export function import in let package typeof var void with yield".split(
		" ",
	),
);

/** Length of the token at `column`: a word, or the one character there. */
const tokenLength = (line: string, column: number) =>
	/^[\w$]+/.exec(line.slice(column))?.[0].length ?? 1;

/**
 * Collects a declaration file's lines and the positions of mapped names within
 * them, then writes the file and its declaration map.
 */
class Writer {
	private readonly lines: string[] = [];
	private readonly mappings: Mapping[] = [];

	constructor(private readonly file: string) {}

	line(text: string) {
		this.lines.push(...text.split("\n"));
	}

	/**
	 * A line holding `name`, which leads to `source`. `source.length` is the
	 * name's length in its own file; it defaults to the generated name's, which
	 * is only right when the two are spelt the same.
	 */
	mapped(
		before: string,
		name: string,
		after: string,
		source: {
			readonly file: string;
			readonly position: Position;
			readonly length?: number;
		},
		/** Offsets into `after` that lead to the same place. */
		also: ReadonlyArray<number> = [],
	) {
		const line = before + name + after;
		const nameEnd = before.length + name.length;
		const originalLength = source.length ?? name.length;
		for (const column of [
			before.length,
			...also.map((offsetInAfter) => nameEnd + offsetInAfter),
		]) {
			this.mappings.push({
				generated: { line: this.lines.length, column },
				source: path.posix.relative(path.posix.dirname(this.file), source.file),
				original: source.position,
				generatedLength: tokenLength(line, column),
				originalLength,
			});
		}

		this.lines.push(line);
	}

	/** The file's text and its declaration map. */
	finish(): { readonly text: string; readonly map: string } {
		const base = path.posix.basename(this.file);
		// `also` columns can follow the primary name's end, so order the lot.
		this.mappings.sort(
			(left, right) =>
				left.generated.line - right.generated.line ||
				left.generated.column - right.generated.column,
		);
		return {
			text: `${this.lines.join("\n")}\n//# sourceMappingURL=${base}.map\n`,
			map: sourceMap(base, this.mappings),
		};
	}

	/** Adds the file and its map to `files`, under the writer's path. */
	addTo(files: Record<string, string>) {
		const { text, map } = this.finish();
		files[this.file] = text;
		files[`${this.file}.map`] = map;
	}
}

/** Parameters of a method whose parameter list is unfinished. */
const UNKNOWN_PARAMETERS = "{ readonly [name: string]: unknown }";

/**
 * One method's module: a default export that can be called with its
 * parameters, or used with `@wire`, whose configuration may also hold reactive
 * strings. Returns the method's call signature, as a hover writes it.
 *
 * A method whose parameter list is unfinished takes any parameters: the ones
 * read so far are not its signature, and typing them would report errors the
 * finished method may not have.
 */
function renderMethod(
	declarationFile: string,
	{ declared: { file }, method }: ImportableApexMethod,
	mapper: ApexTypeMapper,
	previous: RenderedMethod | undefined,
): RenderedMethod {
	const parameters = method.params.map(
		(param) => [param.name, mapper.parameter(param.type, file)] as const,
	);
	const renderParameters = (render: (type: string) => string) =>
		parameters.map(([name, type]) => `${name}?: ${render(type)}`).join("; ");
	const callParameters = renderParameters((type) => `${type} | null`);
	// A reactive "$property" is a string whatever it refers to, and legacy
	// decorators cannot tell which property that is.
	const wireParameters = renderParameters((type) =>
		type === "string" ? "string | null" : `${type} | string | null`,
	);

	const { exposed } = method;
	let callParameterList = "params?: {}";
	if (method.incomplete) {
		callParameterList = `params?: ${UNKNOWN_PARAMETERS}`;
	} else if (callParameters) {
		callParameterList = `params: { ${callParameters} }`;
	}
	const result = mapper.map(method.type, file);
	const wireConfig = method.incomplete
		? UNKNOWN_PARAMETERS
		: `{ ${wireParameters} }`;
	// Everything the file is written from. Types are mapped before the
	// comparison, because mapping is what collects the shapes they need.
	const inputs = [
		file,
		exposed?.line,
		exposed?.column,
		exposed?.docText,
		method.name,
		callParameterList,
		wireConfig,
		result,
	];
	if (previous && inputs.every((input, at) => input === previous.inputs[at])) {
		return previous;
	}

	const writer = new Writer(declarationFile);
	writer.line('import type * as _ from "../shapes";');
	if (exposed?.docText) {
		writer.line(renderApexDocBlock(exposed.docText).trimEnd());
	}
	const name = RESERVED_WORDS.has(method.name)
		? `${method.name}_`
		: method.name;
	const call = `(${callParameterList}): Promise<${result}>`;
	// Callable, and constructable because that is what `@wire` accepts. The
	// decorator takes the value the adapter delivers from the callback, so it
	// must be the wrapper a wired property or handler receives, not the result.
	const signatures = `: { ${call}; new (callback: (value: _.ApexWireResult<${result}>) => void, context?: any): _.ApexWire<${wireConfig}> };`;
	writer.mapped(
		"declare const ",
		name,
		signatures,
		{
			file,
			position: exposed ?? { line: 0, column: 0 },
			// A reserved word gains a suffix in the generated name only.
			length: method.name.length,
		},
		// A call leads to its signature as well, not only to the constant.
		[signatures.indexOf("("), signatures.indexOf("new (")],
	);
	// The empty namespace gives the constant a parent symbol. Without one,
	// TypeScript takes an import of it for a whole module, and listing code
	// actions on a function that uses it throws ("Expected symbol to be a
	// module", TypeScript 5.9). Exporting the constant by name would too, but
	// would declare a named export the module does not have.
	writer.line(`declare namespace ${name} {}`);
	writer.line(`export default ${name};`);

	return { inputs, ...writer.finish(), signature: `${name}${call}` };
}

/** What each kind of named metadata is at run time. */
const NAMED_TYPES: Record<NamedKind, string> = {
	label: "string",
	customPermission: "boolean",
	resource: "string",
	channel: "object",
};

/** A module whose default export is one value declared in metadata. */
type NamedEntry = {
	readonly module: string;
	readonly type: string;
	readonly source: {
		readonly file: string;
		readonly position: Position;
		readonly length: number;
	};
	/** Shown on hover, e.g. a label's text. */
	readonly doc?: string;
};

/** Prefix of the modules through which components import objects and fields. */
export const SCHEMA_MODULE = "@salesforce/schema/";

/** What a schema import of a field is at run time. */
const SCHEMA_FIELD =
	"{ readonly fieldApiName: string; readonly objectApiName: string }";
/** What a schema import of an object is at run time. */
const SCHEMA_OBJECT = "{ readonly objectApiName: string }";

/**
 * Objects and fields that the project's components import; fields may follow
 * relationships: `Order__c.Parent__r.Total__c`. Only these are declared, as
 * the schema can be large. An object is declared when its metadata file is in
 * the workspace, which is where it leads.
 */
function* schemaImports(
	input: TypingInput,
	project: SalesforceProject,
): Generator<NamedEntry> {
	// A file inside the project, so names resolve as the project sees them.
	const from = `${project.root}/_`;
	const seenModules = new Set<string>();
	for (const file of input.lwc.paths()) {
		if (input.model.projectOf(file) !== project) {
			continue;
		}

		for (const { module } of input.lwc.entry(file)?.imports ?? []) {
			if (!module.startsWith(SCHEMA_MODULE) || seenModules.has(module)) {
				continue;
			}

			seenModules.add(module);
			const [object, ...fieldPath] = module
				.slice(SCHEMA_MODULE.length)
				.split(".");
			if (fieldPath.length === 0) {
				const objectFile = input.sobjects.object(object, from)?.file;
				if (objectFile) {
					yield {
						module,
						type: SCHEMA_OBJECT,
						source: {
							file: objectFile,
							position: { line: 0, column: 0 },
							length: 0,
						},
						doc: `\`${object}\`: object`,
					};
				}
				continue;
			}

			// Each field but the last is a relationship to the next object.
			let current = object;
			let field: ReturnType<SObjectIndex["field"]>;
			for (const name of fieldPath) {
				field = input.sobjects.field(current, name, from);
				if (!field) {
					break;
				}

				current = input.sobjects.target(field, from);
			}

			if (field) {
				yield {
					module,
					type: SCHEMA_FIELD,
					source: {
						file: field.file,
						position: field.position,
						// A view from outside the namespace prefixes the name in
						// memory only; the file holds the unprefixed spelling.
						length: field.nameLength ?? field.name.length,
					},
					doc: `\`${[object, ...fieldPath].join(".")}\`: ${fieldKind(field)}`,
				};
			}
		}
	}
}

/** `Currency`, `Lookup to Account`; a described field has only its Apex type. */
export function fieldKind(
	field: NonNullable<ReturnType<SObjectIndex["field"]>>,
) {
	const kind = field.type || field.apexType || "field";
	return field.referenceTo ? `${kind} to ${field.referenceTo}` : kind;
}

/** The named file: one exported constant per entry, with its doc. */
function renderNamed(
	declarationFile: string,
	entries: ReadonlyArray<NamedEntry>,
	files: Record<string, string>,
) {
	const writer = new Writer(declarationFile);
	for (const entry of entries) {
		if (entry.doc !== undefined) {
			// A comment cannot contain its own end.
			const docLines = entry.doc.replace(/\*\//g, "*\\/").split("\n");
			writer.line(
				["/**", ...docLines.map((line) => ` * ${line}`), " */"].join("\n"),
			);
		}

		writer.mapped(
			"export declare const ",
			namedExport(entry.module),
			`: ${entry.type};`,
			entry.source,
		);
	}
	writer.addTo(files);
}

/**
 * The shapes file: the interfaces every method module refers to as `_.Name`,
 * and the shapes the mapper collected.
 */
function renderShapes(
	declarationFile: string,
	mapper: ApexTypeMapper,
	files: Record<string, string>,
) {
	const writer = new Writer(declarationFile);
	writer.line('import type * as _ from "./shapes";');
	writer.line(
		"export interface ApexWire<Config> { update(config: Config, context?: any): void; connect(): void; disconnect(): void }",
	);
	// What `@wire` delivers: the method's result once it arrives, or the error
	// that replaced it.
	writer.line(
		"export interface ApexWireResult<Result> { data?: Result; error?: unknown }",
	);
	writer.line("export interface SObjectRecord { [field: string]: any }");
	for (const shape of mapper.allShapes()) {
		const base = shape.base ? ` extends _.${shape.base}` : "";
		writer.line(`export interface ${shape.name}${base} {`);
		for (const field of shape.fields) {
			writer.mapped(
				"\t",
				field.name,
				`${field.optional ? "?" : ""}: ${field.type};`,
				{
					file: field.file,
					position: field.position,
					length: field.length,
				},
			);
		}
		writer.line("}");
	}
	writer.addTo(files);
}
