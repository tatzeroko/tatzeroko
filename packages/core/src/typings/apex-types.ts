import { type ApexMember, type ApexType, isAuraEnabled } from "../apex/facts";
import type { Position } from "../apex/position";
import type { ApexIndex, TypeResolution } from "../index/apex-index";
import { elementType } from "../index/infer";
import { isSObjectName } from "../index/platform";
import { isStandardObjectName } from "../index/standard-objects";
import {
	fieldTypeScript,
	type SObjectIndex,
	type SObjectView,
} from "../metadata/sobject-index";
import type { SalesforceProject, Visibility } from "../workspace/model";

export type ApexTypeResolution = {
	readonly file: string;
	readonly type: ApexType;
	readonly visibility: Visibility;
};

export type ApexTypeResolver = (
	apexType: string,
	fromFile: string,
) => ReadonlyArray<ApexTypeResolution> | undefined;

const toTypingResolution = ({
	file,
	type,
	visibility,
}: TypeResolution): ApexTypeResolution => ({ file, type, visibility });

/** Names the shapes file declares itself, which no shape may take. */
const RESERVED_SHAPE_NAMES = new Set(["SObjectRecord", "ApexWire"]);

/** TypeScript for Apex's built-in types, by lower-case Apex name. */
const PRIMITIVES = new Map([
	["string", "string"],
	["id", "string"],
	["integer", "number"],
	["long", "number"],
	["double", "number"],
	["decimal", "number"],
	["boolean", "boolean"],
	["date", "string"],
	["datetime", "string"],
	["time", "string"],
	["blob", "string"],
	["object", "any"],
	["void", "void"],
	["sobject", "_.SObjectRecord"],
]);

/**
 * Methods LWC can import: static, `@AuraEnabled` methods of top-level classes
 * that are public or global, as Salesforce requires.
 */
export const auraMethods = (type: ApexType): ApexMember[] =>
	type.kind === "class" && type.outer === undefined
		? type.members.filter(
				(member) =>
					member.kind === "method" &&
					member.modifiers.includes("static") &&
					!member.modifiers.includes("private") &&
					!member.modifiers.includes("protected") &&
					isAuraEnabled(member),
			)
		: [];

/** A property of a shape, and the declaration it leads to. */
export type ShapeField = {
	readonly name: string;
	readonly type: string;
	readonly optional: boolean;
	readonly file: string;
	readonly position: Position;
	/** Length of the field's name in `file`; a relationship differs. */
	readonly length: number;
};

/** An interface in the shapes file, for an Apex class or an SObject. */
export type Shape = {
	readonly name: string;
	/** Another shape it extends, by name without the `_.` prefix. */
	readonly base?: string;
	readonly fields: ReadonlyArray<ShapeField>;
};

/**
 * Maps Apex types to TypeScript and records the class and object shapes they
 * need. Shape references are written `_.Name`, so no class name can shadow a
 * global type.
 */
export class ApexTypeMapper {
	/** By shape name; undefined while a shape's members are still being mapped. */
	private readonly shapes = new Map<string, Shape | undefined>();
	private readonly names = new Map<string, string>();
	/**
	 * Objects' shapes by asking project (undefined outside every project) and
	 * then by lower-case object name. A shape's fields depend on which
	 * project's metadata and dependencies the asking file sees, so one
	 * generation run, which imports methods from several projects, keeps one
	 * shape per context.
	 */
	private readonly objects = new Map<
		SalesforceProject | undefined,
		Map<string, string>
	>();

	constructor(
		private readonly index: ApexIndex | undefined,
		private readonly sobjects: SObjectIndex,
		private readonly resolveType?: ApexTypeResolver,
	) {}

	/** In name order, so output does not depend on discovery order. */
	allShapes(): Shape[] {
		return [...this.shapes.values()]
			.filter((shape): shape is Shape => shape !== undefined)
			.sort((a, b) => (a.name < b.name ? -1 : 1));
	}

	/**
	 * TypeScript for an Apex type as written in `fromFile`. Maps are keyed by
	 * string; a type that resolves to several declarations, only to classes of
	 * projects the file's does not depend on, or to none and is neither an
	 * object the metadata knows nor named like one, is `any`.
	 */
	map(apexType: string, fromFile: string): string {
		const type = apexType.replace(/\s+/g, "");
		const primitive = PRIMITIVES.get(type.toLowerCase());
		if (primitive) {
			return primitive;
		}

		const mapMatch = /^(?:system\.)?map<[^,]+,(.+)>$/i.exec(type);
		if (mapMatch) {
			return `Record<string, ${this.map(mapMatch[1], fromFile)}>`;
		}

		const element = elementType(type);
		if (element !== undefined) {
			return arrayOf(this.map(element, fromFile));
		}

		const resolved =
			this.resolveType?.(type, fromFile) ??
			this.index?.resolveType(type, fromFile).map(toTypingResolution) ??
			[];
		if (resolved.length === 1 && resolved[0].visibility !== "undeclared") {
			return this.classShape(resolved[0]);
		}

		// An undeclared project's class is not this org's; it is not an object
		// either, so nothing is known.
		if (resolved.length > 0 || !/^\w+$/.test(type)) {
			return "any";
		}

		// A name nothing declares may be a class, an enum, a platform type or an
		// object without metadata here: only an SObject suffix tells which, or a
		// standard object's name, which the reference fixes.
		const object = this.sobjects.object(type, fromFile);
		if (object) {
			return this.objectShape(object, fromFile);
		}
		// AggregateResult is Salesforce's read-only SObject query-result type,
		// not a standard object. Its fields depend on the aggregate query.
		if (type.toLowerCase() === "aggregateresult") {
			return "_.SObjectRecord";
		}
		return isSObjectName(type) || isStandardObjectName(type)
			? "_.SObjectRecord"
			: "any";
	}

	/**
	 * Type of a parameter. Apex accepts missing and null values, subclasses and
	 * partial objects, so only simple values are checked.
	 */
	parameter(apexType: string, fromFile: string): string {
		const type = this.map(apexType, fromFile);
		// `unknown` takes the same values as `any` here and cannot spread from it.
		return /^(?:string|number|boolean)(?:\[\])*$/.test(type) ? type : "unknown";
	}

	/** A free shape name: `base`, or `base_2`, `base_3` and so on. */
	private reserve(base: string): string {
		let name = base;
		for (
			let suffix = 2;
			this.shapes.has(name) || RESERVED_SHAPE_NAMES.has(name);
			suffix++
		) {
			name = `${base}_${suffix}`;
		}

		// Reserved before its members are mapped, because shapes may be recursive.
		this.shapes.set(name, undefined);
		return name;
	}

	/**
	 * A shape for an object's records, once per object. A custom
	 * lookup's relationship (`Parent__r` beside `Parent__c`) is mapped too; of
	 * described fields with the same name, the first is kept.
	 */
	private objectShape(view: SObjectView, fromFile: string): string {
		const from = this.sobjects.askingProject(fromFile);
		const shapesOfProject = this.objects.get(from);
		const key = view.name.toLowerCase();
		const known = shapesOfProject?.get(key);
		if (known) {
			return `_.${known}`;
		}

		const name = this.reserve(view.name);
		if (shapesOfProject) {
			shapesOfProject.set(key, name);
		} else {
			this.objects.set(from, new Map([[key, name]]));
		}
		const fields: ShapeField[] = [];
		for (const field of view.fields.values()) {
			const { file, position } = field;
			if (field.apexType) {
				if (fields.some(({ name: existing }) => existing === field.name)) {
					continue;
				}

				fields.push({
					name: field.name,
					type: describedType(field.apexType),
					optional: false,
					file,
					position,
					length: field.nameLength ?? field.name.length,
				});
				continue;
			}
			// Unqueried fields are absent, but optional ones would flag valid reads.
			fields.push({
				name: field.name,
				type: fieldTypeScript(this.sobjects.valueType(field)),
				optional: false,
				file,
				position,
				length: field.nameLength ?? field.name.length,
			});
			if (!field.referenceTo || !field.name.endsWith("__c")) {
				continue;
			}

			// The relationship is spelt `__r` where the field is `__c`.
			fields.push({
				name: `${field.name.slice(0, -1)}r`,
				type: this.map(field.referenceTo, fromFile),
				optional: false,
				file,
				position,
				length: field.nameLength ?? field.name.length,
			});
		}

		this.shapes.set(name, { name, base: "SObjectRecord", fields });
		return `_.${name}`;
	}

	/**
	 * A shape for a class's serialised instances, once per class: its non-static
	 * `@AuraEnabled` fields and properties, its superclasses' included. An enum
	 * is a union of its value names; interfaces and the like are `any`.
	 */
	private classShape({ type, file }: ApexTypeResolution): string {
		const identity = `${file}\0${type.outer ? `${type.outer}.` : ""}${type.name}`;
		const known = this.names.get(identity);
		if (known) {
			return `_.${known}`;
		}

		if (type.kind === "enum") {
			return (
				type.members.map(({ name }) => JSON.stringify(name)).join(" | ") ||
				"never"
			);
		}

		if (type.kind !== "class") {
			return "any";
		}

		const name = this.reserve(
			[type.outer, type.name].filter(Boolean).join("_"),
		);
		this.names.set(identity, name);
		const fields = new Map<string, ShapeField>();
		// Inherited properties are serialised too; the subclass one wins.
		const seen = new Set<ApexType>();
		let level: ApexTypeResolution | undefined = {
			type,
			file,
			visibility: "own",
		};
		while (level && !seen.has(level.type)) {
			seen.add(level.type);
			const owner: ApexTypeResolution = level;
			for (const member of owner.type.members) {
				const { exposed } = member;
				const isSerialised =
					(member.kind === "field" || member.kind === "property") &&
					!member.modifiers.includes("static");
				if (!isSerialised || !exposed || fields.has(member.name)) {
					continue;
				}

				fields.set(member.name, {
					name: member.name,
					type: this.map(member.type, owner.file),
					optional: false,
					file: owner.file,
					position: exposed,
					length: member.name.length,
				});
			}

			// The first supertype that resolves to exactly one class.
			level = owner.type.superTypes
				.map(
					(superType) =>
						this.resolveType?.(superType, owner.file) ??
						this.index
							?.resolveType(superType, owner.file)
							.map(toTypingResolution) ??
						[],
				)
				.find(
					(found) =>
						found.length === 1 &&
						found[0].type.kind === "class" &&
						found[0].visibility !== "undeclared",
				)?.[0];
		}

		// A subclass instance may be returned, with more properties than we list.
		const isOpen = type.modifiers.some(
			(modifier) => modifier === "virtual" || modifier === "abstract",
		);
		this.shapes.set(name, {
			name,
			...(isOpen ? { base: "SObjectRecord" } : {}),
			fields: [...fields.values()],
		});
		return `_.${name}`;
	}
}

/** Objects are not expanded, or one would bring the whole schema with it. */
function describedType(apexType: string): string {
	const simple = PRIMITIVES.get(apexType.toLowerCase());
	if (simple) {
		return simple;
	}
	return elementType(apexType) === undefined ? "any" : "any[]";
}

/** An array type, parenthesising a union element. */
const arrayOf = (element: string) =>
	element.includes("|") ? `(${element})[]` : `${element}[]`;
